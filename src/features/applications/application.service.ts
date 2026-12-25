import { cachedList } from '../../shared/utils/listCache';
import mongoose from 'mongoose';
import {
  runCandidateScoring,
  runResumeParsing,
  runResumeValidation,
} from '../../jobs';
import { AppError } from '../../shared/utils/AppError';
import { emitToAts } from '../../sockets';
import { createLog } from '../activity-logs/activityLog.service';
import Candidate from '../candidates/candidate.model';
import * as candidateService from '../candidates/candidate.service';
import type { ICandidate } from '../candidates/candidate.types';
import DispositionReason from '../disposition-reasons/dispositionReason.model';
import logger from '../../shared/utils/logger';
import { cancelUpcomingInterviews } from '../interviews/interview.service';
import Job from '../jobs/job.model';
import { closeCrmForVa } from '../users/crmExit';
import {
  createAssignmentForHire,
  syncAssignmentWithHire,
  type HireRecord,
} from '../assignments/hireAssignment';
import Application from './application.model';
import { formatHireDay, hireDayProblem, parseHireDay } from './hireDate';
import {
  describeEmploymentType,
  describeOfficeHours,
  normalizeOfficeHours,
  type EmploymentType,
  type OfficeHours,
} from './workSchedule';
import type {
  ApproveApplicationInput,
  CreateApplicationInput,
  HireApplicationInput,
  IApplication,
  MoveStageInput,
  MoveToTalentPoolInput,
  RejectApplicationInput,
} from './application.types';

const loadGetAllApplications = async (filters: {
  jobId?: string;
  candidateId?: string;
  /** Only these candidates (a restricted user's scope). */
  candidateIds?: string[];
  clientId?: string;
  phase?: string;
  page?: number;
  limit?: number;
}) => {
  const query: Record<string, unknown> = {};
  if (filters.jobId) query.jobId = filters.jobId;
  if (filters.candidateIds !== undefined) {
    const allowed = filters.candidateIds;
    query.candidateId = filters.candidateId
      ? allowed.includes(String(filters.candidateId))
        ? filters.candidateId
        : { $in: [] }
      : { $in: allowed };
  } else if (filters.candidateId) query.candidateId = filters.candidateId;
  if (filters.clientId) query.clientId = filters.clientId;
  if (filters.phase) query.phase = filters.phase;

  const page = filters.page ?? 1;
  const limit = filters.limit ?? 20;
  const skip = (page - 1) * limit;

  const [applications, total] = await Promise.all([
    Application.find(query).sort({ createdAt: -1 }).skip(skip).limit(limit),
    Application.countDocuments(query),
  ]);

  return {
    applications: applications.map(a => a.toSafeObject()),
    total,
    page,
    limit,
    totalPages: Math.ceil(total / limit),
  };
};

/**
 * Reason stored on an application closed by a move to the Talent Pool. The ATS
 * job pages match on this exact text to leave those candidates out.
 */
const MOVED_TO_TALENT_POOL = 'Moved to Talent Pool';

/**
 * Candidates shown under each job: every application except pending ones and
 * rejections into the permanently-ineligible destination. A rejection whose
 * candidate is gone or has since been made permanently ineligible is skipped
 * too, matching what the job cards counted from the full candidate list. The
 * same goes for a hired candidate later marked permanently ineligible.
 * Candidates moved off the job into the Talent Pool have left it: not counted.
 */
export const getCandidateCountsByJob = async (
  /** Only count these candidates (a restricted user's scope). */
  candidateIds?: string[]
): Promise<Record<string, number>> => {
  const apps = await Application.find(
    {
      phase: { $ne: 'pending' },
      ...(candidateIds !== undefined
        ? { candidateId: { $in: candidateIds } }
        : {}),
    },
    'jobId phase candidateId dispositionDestination dispositionReasonId rejectionReason closedAt'
  ).lean();

  const closedCandidateIds = [
    ...new Set(
      apps.filter(a => a.phase !== 'approved').map(a => String(a.candidateId))
    ),
  ];
  const visible = new Set(
    (
      await Candidate.find(
        {
          _id: { $in: closedCandidateIds },
          eligibilityStatus: { $ne: 'permanently_ineligible' },
        },
        '_id'
      ).lean()
    ).map(c => String(c._id))
  );

  const counts: Record<string, number> = {};
  for (const a of apps) {
    if (a.phase === 'rejected') {
      if (a.dispositionDestination === 'permanently_ineligible') continue;
      if (
        a.rejectionReason === MOVED_TO_TALENT_POOL &&
        !a.closedAt &&
        !a.dispositionReasonId
      )
        continue;
    }
    if (a.phase !== 'approved' && !visible.has(String(a.candidateId))) continue;
    const key = String(a.jobId);
    counts[key] = (counts[key] ?? 0) + 1;
  }
  return counts;
};

export const getApplicationById = async (id: string): Promise<IApplication> => {
  const application = await Application.findById(id);
  if (!application) {
    throw new AppError(404, 'APPLICATION_NOT_FOUND', 'Application not found');
  }
  return application.toSafeObject();
};

/**
 * Look up a candidate's application for a specific job.
 * Returns null when none exists. Used to pre-empt the unique
 * (candidateId, jobId) index before attempting a job change.
 */
export const findApplication = async (
  candidateId: string,
  jobId: string
): Promise<IApplication | null> => {
  const application = await Application.findOne({ candidateId, jobId });
  return application ? application.toSafeObject() : null;
};

/**
 * Compensating delete for a partially-applied composite operation.
 *
 * Used only to roll back an application that was just created when a
 * subsequent step in the same request failed — never exposed as a route, so
 * the "no deleting applications" rule still holds for users.
 */
export const removeApplicationById = async (id: string): Promise<void> => {
  await Application.deleteOne({ _id: id });
  emitToAts('applications', 'application:deleted', { _id: id });
};

export const createApplication = async (
  input: CreateApplicationInput
): Promise<IApplication> => {
  const candidate = await Candidate.findById(input.candidateId);
  if (!candidate) {
    throw new AppError(404, 'CANDIDATE_NOT_FOUND', 'Candidate not found');
  }

  const job = await Job.findById(input.jobId);
  if (!job) {
    throw new AppError(404, 'JOB_NOT_FOUND', 'Job not found');
  }

  // Permanently ineligible candidate trying to apply — block the application
  const isBlocked = candidate.eligibilityStatus === 'permanently_ineligible';

  if (input.source === 'direct_apply' && job.status !== 'open' && !isBlocked) {
    throw new AppError(
      400,
      'JOB_CLOSED',
      'This job is not accepting applications'
    );
  }

  const existing = await Application.findOne({
    candidateId: input.candidateId,
    jobId: input.jobId,
  });
  // (candidateId, jobId) is unique, so a candidate can never get a second
  // application for the same job. The one exception is an application that was
  // closed as a plain move (job change / removal to the Talent Pool): it has
  // no disposition (`closedAt` is null), so assigning the candidate back to
  // that job reopens it instead of failing. Real rejections stay closed.
  const isReopen =
    !!existing &&
    existing.phase === 'rejected' &&
    !existing.closedAt &&
    input.source === 'assigned' &&
    !isBlocked;
  if (existing && !isReopen) {
    throw new AppError(
      409,
      'CANDIDATE_ALREADY_APPLIED',
      'Candidate has already applied to this job'
    );
  }

  let phase: string;
  let currentStage: {
    stageId: mongoose.Types.ObjectId;
    stageName: string;
    assignedAt: Date;
    assignedBy: mongoose.Types.ObjectId | null;
  } | null;

  // Blocked applications always stay pending regardless of source
  if (isBlocked) {
    phase = 'pending';
    currentStage = null;
  } else if (input.source === 'direct_apply') {
    phase = 'pending';
    currentStage = null;
  } else {
    if (!job.pipeline || job.pipeline.stages.length === 0) {
      throw new AppError(
        422,
        'APPLICATION_NO_PIPELINE',
        'Job must have a pipeline before candidates can be assigned'
      );
    }
    const firstStage = job.pipeline.stages.sort(
      (a: { order: number }, b: { order: number }) => a.order - b.order
    )[0];
    phase = 'approved';
    currentStage = {
      stageId: firstStage._id,
      stageName: firstStage.name,
      assignedAt: new Date(),
      assignedBy: input.createdBy
        ? new mongoose.Types.ObjectId(input.createdBy)
        : null,
    };
  }

  let application;
  if (existing && isReopen) {
    existing.phase = phase;
    existing.currentStage = currentStage as typeof existing.currentStage;
    existing.source = input.source;
    existing.isBlocked = false;
    existing.approvedAt = null;
    existing.approvedBy = null;
    existing.rejectedAt = null;
    existing.rejectedBy = null;
    existing.rejectionReason = null;
    existing.lastStage = null;
    await existing.save();
    application = existing;
  } else {
    application = await Application.create({
      candidateId: input.candidateId,
      jobId: input.jobId,
      clientId: input.clientId,
      source: input.source,
      phase,
      currentStage,
      isBlocked,
      createdBy: input.createdBy
        ? new mongoose.Types.ObjectId(input.createdBy)
        : null,
    });
  }

  if (
    (input.source === 'internal_upload' || input.source === 'assigned') &&
    !isBlocked
  ) {
    // Attribute the derived status change to whoever created the application,
    // otherwise the candidate timeline shows an unattributed "changed the
    // candidate status" entry that reads as a system event.
    //
    // A hired candidate must stay hired. Assigning them to a further job is
    // additive — they join that job's pipeline while remaining an employee —
    // so mirroring the new phase onto the candidate would silently un-hire
    // them and hide their CRM access.
    if (candidate.status !== 'hired') {
      await candidateService.updateCandidateStatus(
        input.candidateId,
        'approved',
        input.createdBy ?? null
      );
    }
  }

  if (input.source === 'direct_apply' && !isBlocked) {
    runResumeValidation(application._id.toString());
  }

  // Trigger resume parsing for any source if candidate has raw text
  // but parsedData is missing or hollow (empty skills + experience + education)
  if (candidate.resumeRawText && candidate.resumeRawText.trim() !== '') {
    const pd = candidate.parsedData;
    const hasContent =
      pd &&
      ((pd.skills && pd.skills.length > 0) ||
        (pd.experience && pd.experience.length > 0) ||
        (pd.education && pd.education.length > 0));
    if (!hasContent) {
      runResumeParsing(candidate._id.toString());
    }
  }

  createLog({
    action: isBlocked ? 'ineligible_reapply_blocked' : 'applied',
    resourceType: 'application',
    resourceId: application._id.toString(),
    relatedType: 'candidate',
    relatedId: input.candidateId,
    metadata: {
      source: input.source,
      phase,
      isBlocked,
      ...(isReopen ? { reopened: true } : {}),
    },
    performedBy: input.createdBy ?? null,
  });

  const result = application.toSafeObject();
  emitToAts(
    'applications',
    isReopen ? 'application:updated' : 'application:created',
    result
  );
  return result;
};

export const approveApplication = async (
  id: string,
  input: ApproveApplicationInput,
  startStageId?: string
): Promise<IApplication> => {
  const application = await Application.findById(id);
  if (!application) {
    throw new AppError(404, 'APPLICATION_NOT_FOUND', 'Application not found');
  }
  if (application.phase !== 'pending') {
    throw new AppError(
      400,
      'APPLICATION_INVALID_PHASE',
      'Only pending applications can be approved'
    );
  }

  const job = await Job.findById(application.jobId);
  if (!job?.pipeline || job.pipeline.stages.length === 0) {
    throw new AppError(
      422,
      'APPLICATION_NO_PIPELINE',
      'Job must have a pipeline assigned before approving candidates'
    );
  }

  // Use the specified startStageId if provided, otherwise default to first stage
  let targetStage = job.pipeline.stages.sort(
    (a: { order: number }, b: { order: number }) => a.order - b.order
  )[0];

  if (startStageId) {
    const found = job.pipeline.stages.find(
      (s: any) => s._id.toString() === startStageId
    );
    if (found) targetStage = found;
  }

  application.phase = 'approved';
  application.currentStage = {
    stageId: targetStage._id,
    stageName: targetStage.name,
    assignedAt: new Date(),
    assignedBy: new mongoose.Types.ObjectId(input.approvedBy),
  };
  application.approvedAt = new Date();
  application.approvedBy = new mongoose.Types.ObjectId(input.approvedBy);
  await application.save();

  runCandidateScoring(
    String(application.candidateId),
    String(application.jobId)
  );

  // A hired candidate stays hired while joining another job's pipeline, and a
  // pooled candidate leaves the Talent Pool once they are in a pipeline.
  const approvedCandidate = await Candidate.findById(
    application.candidateId
  ).select('status inTalentPool');
  if (approvedCandidate?.status !== 'hired') {
    await candidateService.updateCandidateStatus(
      String(application.candidateId),
      'approved',
      input.approvedBy
    );
  }
  if (approvedCandidate?.inTalentPool) {
    await candidateService.updateTalentPool(
      String(application.candidateId),
      'remove',
      undefined,
      input.approvedBy
    );
  }

  createLog({
    action: 'approved',
    resourceType: 'application',
    resourceId: id,
    relatedType: 'candidate',
    relatedId: String(application.candidateId),
    metadata: { stageName: targetStage.name },
    performedBy: input.approvedBy,
  });

  const result = application.toSafeObject();
  emitToAts('applications', 'application:updated', result);
  emitToAts('applications', 'application:phaseChanged', {
    _id: result._id,
    phase: 'approved',
  });
  return result;
};

export const rejectApplication = async (
  id: string,
  input: RejectApplicationInput
): Promise<IApplication> => {
  const application = await Application.findById(id);
  if (!application) {
    throw new AppError(404, 'APPLICATION_NOT_FOUND', 'Application not found');
  }
  if (application.phase !== 'pending' && application.phase !== 'approved') {
    throw new AppError(
      400,
      'APPLICATION_INVALID_PHASE',
      'Only pending or approved applications can be rejected'
    );
  }

  const performedById = new mongoose.Types.ObjectId(input.rejectedBy);
  const now = new Date();

  // ── A candidate still live on another job keeps that job untouched ──
  // Banning or pooling them here would silently destroy the other pipeline,
  // so a non-final reject is a plain "remove from this job" with no
  // platform-wide side effects.
  const otherLiveApplications = await Application.countDocuments({
    candidateId: application.candidateId,
    _id: { $ne: application._id },
    phase: { $in: ['pending', 'approved'] },
  });
  const isFinalReject = otherLiveApplications === 0;

  // ── Resolve the structured reason ──
  //
  // The reason is recorded on EVERY reject, final or not: a recruiter who
  // picks "Not enough experience" expects to see it on the application, and
  // discarding it loses the only durable record of why someone was removed
  // from a job. Only the DESTINATION (ban / talent pool) is restricted to a
  // final reject, because applying it would affect the candidate platform-wide.
  let reasonLabel: string | null = input.reason?.trim() || null;
  let reasonId: mongoose.Types.ObjectId | null = null;
  let destination: 'candidate_pool' | 'permanently_ineligible' | null = null;

  if (input.rejectionReasonId) {
    const reason = await DispositionReason.findById(input.rejectionReasonId);
    if (!reason) {
      throw new AppError(
        404,
        'DISPOSITION_REASON_NOT_FOUND',
        'Disposition reason not found'
      );
    }
    if (!reason.isActive) {
      throw new AppError(
        400,
        'DISPOSITION_REASON_INACTIVE',
        'This disposition reason is no longer active'
      );
    }
    if (
      reason.requireInternalNotes &&
      (!input.internalNotes || input.internalNotes.trim() === '')
    ) {
      throw new AppError(
        422,
        'INTERNAL_NOTES_REQUIRED',
        'Internal notes are required for this disposition reason'
      );
    }

    reasonId = new mongoose.Types.ObjectId(input.rejectionReasonId);
    reasonLabel = reason.label;

    // Only a final reject routes the candidate anywhere.
    if (isFinalReject) {
      // A reason in the permanently-ineligible category always wins.
      destination =
        reason.defaultEligibility === 'permanently_ineligible'
          ? 'permanently_ineligible'
          : (input.destination ?? 'candidate_pool');
    }
  }

  // Preserve the last pipeline stage for historical reference.
  if (application.currentStage) {
    application.lastStage = application.currentStage;
  } else {
    application.lastStage = null;
  }
  application.currentStage = null;

  application.phase = 'rejected';
  application.rejectedAt = now;
  application.rejectedBy = performedById;
  application.rejectionReason = reasonLabel;

  // Disposition payload — only when this was the candidate's last live job.
  if (destination) {
    application.closedAt = now;
    application.closedBy = performedById;
    application.dispositionDate = now;
    application.dispositionReasonId = reasonId;
    application.dispositionDestination = destination;
    application.internalNotes = input.internalNotes ?? null;
  }

  await application.save();

  createLog({
    action: input.isJobMove ? 'job_changed' : 'rejected',
    resourceType: 'application',
    resourceId: id,
    relatedType: 'candidate',
    relatedId: String(application.candidateId),
    metadata: {
      reason: application.rejectionReason,
      reasonId: input.rejectionReasonId ?? null,
      destination,
      internalNotes: input.internalNotes ?? null,
      isFinalReject,
      ...(input.isJobMove
        ? { movedToJobTitle: input.movedToJobTitle ?? null }
        : {}),
      ...(input.movedToTalentPool ? { movedToTalentPool: true } : {}),
    },
    performedBy: input.rejectedBy,
  });

  // ── Candidate side-effects — only on the final (decisive) reject ──
  // A candidate is never moved to Talent Pool or Ineligible automatically on a
  // non-final reject; that only happens when the destination is explicitly
  // chosen, which the UI offers exclusively on the last live application.
  const alreadyPooled =
    destination === 'candidate_pool' &&
    !!(await Candidate.exists({
      _id: application.candidateId,
      inTalentPool: true,
    }));
  if (destination) {
    // A candidate already in the pool keeps their original date and notes.
    if (!alreadyPooled) {
      await candidateService.updateTalentPool(
        String(application.candidateId),
        destination === 'candidate_pool' ? 'add' : 'remove',
        destination === 'candidate_pool'
          ? (input.internalNotes ?? undefined)
          : undefined,
        input.rejectedBy
      );
    }

    if (destination === 'permanently_ineligible') {
      await candidateService.updateCandidateEligibility(
        String(application.candidateId),
        'permanently_ineligible',
        input.rejectionReasonId,
        input.rejectedBy
      );
    }

    createLog({
      action: 'disposition',
      resourceType: 'candidate',
      resourceId: String(application.candidateId),
      relatedType: 'application',
      relatedId: id,
      metadata: {
        destination,
        reasonId: input.rejectionReasonId ?? null,
        reasonLabel,
        lastStage: application.lastStage?.stageName ?? null,
        internalNotes: input.internalNotes ?? null,
      },
      performedBy: input.rejectedBy,
    });
  }

  const result = application.toSafeObject();
  emitToAts('applications', 'application:updated', result);
  emitToAts('applications', 'application:phaseChanged', {
    _id: result._id,
    phase: 'rejected',
  });
  await cancelUpcomingInterviews(id, input.rejectedBy);
  return result;
};

/**
 * Remove a candidate from one job and park them in the Talent Pool.
 *
 * Not a rejection: no reason is required, no disposition is recorded and the
 * activity entry is `job_changed`, so reports and the timeline never count it
 * as one. The pool flag is candidate-level and harmless, so it is applied even
 * when the candidate is still live on another job — that job is untouched.
 */
export const moveToTalentPool = async (
  id: string,
  input: MoveToTalentPoolInput
): Promise<IApplication> => {
  const application = await rejectApplication(id, {
    rejectedBy: input.movedBy,
    isJobMove: true,
    movedToTalentPool: true,
    reason: MOVED_TO_TALENT_POOL,
  });

  const candidate = await Candidate.findById(application.candidateId);
  // Skip when already pooled (keeps the original date and notes) or banned
  // (a permanently ineligible candidate is never also in the pool).
  if (
    candidate &&
    !candidate.inTalentPool &&
    candidate.eligibilityStatus !== 'permanently_ineligible'
  ) {
    await candidateService.updateTalentPool(
      String(candidate._id),
      'add',
      input.notes,
      input.movedBy
    );
  }

  return application;
};

/**
 * Mark a hired VA who resigned or was let go as permanently ineligible.
 *
 * The hire record is kept as history. Any other job they are still being
 * considered for is closed first, so a failure part way leaves them eligible
 * and the action can simply be run again. For the same reason the CRM is
 * closed for them (login off, assignments ended) before they are moved.
 */
export const markHiredIneligible = async (
  candidateId: string,
  input: { rejectionReasonId: string; internalNotes?: string },
  performedBy: string
): Promise<ICandidate> => {
  const candidate = await Candidate.findById(candidateId);
  if (!candidate)
    throw new AppError(404, 'CANDIDATE_NOT_FOUND', 'Candidate not found');
  if (candidate.eligibilityStatus === 'permanently_ineligible')
    throw new AppError(
      400,
      'CANDIDATE_ALREADY_INELIGIBLE',
      'This candidate is already permanently ineligible'
    );
  if (candidate.status !== 'hired')
    throw new AppError(
      400,
      'CANDIDATE_NOT_HIRED',
      'Only a hired candidate can be marked ineligible here. Reject the candidate instead.'
    );

  const reason = await DispositionReason.findById(input.rejectionReasonId);
  if (!reason)
    throw new AppError(
      404,
      'DISPOSITION_REASON_NOT_FOUND',
      'Disposition reason not found'
    );
  if (!reason.isActive)
    throw new AppError(
      400,
      'DISPOSITION_REASON_INACTIVE',
      'This disposition reason is no longer active'
    );
  const internalNotes = input.internalNotes?.trim() || null;
  if (reason.requireInternalNotes && !internalNotes)
    throw new AppError(
      422,
      'INTERNAL_NOTES_REQUIRED',
      'Internal notes are required for this disposition reason'
    );

  const live = await Application.find({
    candidateId,
    phase: { $in: ['pending', 'approved'] },
  }).select('_id');
  for (const { _id } of live) {
    // Label only, no reason id: that keeps this a plain close, and the
    // candidate-level change below happens once.
    await rejectApplication(String(_id), {
      rejectedBy: performedBy,
      reason: reason.label,
    });
  }

  await closeCrmForVa(candidateId, performedBy);

  candidate.eligibilityStatus = 'permanently_ineligible';
  candidate.permanentlyIneligibleAt = new Date();
  candidate.permanentlyIneligibleBy = new mongoose.Types.ObjectId(performedBy);
  candidate.permanentlyIneligibleReason = new mongoose.Types.ObjectId(
    input.rejectionReasonId
  );
  // A banned candidate is never also in the talent pool.
  candidate.inTalentPool = false;
  candidate.talentPoolAddedAt = null;
  candidate.talentPoolNotes = null;
  await candidate.save();

  createLog({
    action: 'eligibility_changed',
    resourceType: 'candidate',
    resourceId: candidateId,
    metadata: {
      from: 'eligible',
      to: 'permanently_ineligible',
      reason: reason.label,
      reasonId: input.rejectionReasonId,
      internalNotes,
      wasHired: true,
    },
    performedBy,
  });

  const result = {
    ...candidate.toSafeObject(),
    permanentlyIneligibleReasonLabel: reason.label,
  };
  emitToAts('candidates', 'candidate:updated', result);
  return result;
};

export const moveStage = async (
  id: string,
  input: MoveStageInput
): Promise<IApplication> => {
  const application = await Application.findById(id);
  if (!application) {
    throw new AppError(404, 'APPLICATION_NOT_FOUND', 'Application not found');
  }
  if (application.phase !== 'approved') {
    throw new AppError(
      400,
      'APPLICATION_INVALID_PHASE',
      'Can only move stages for approved applications'
    );
  }

  const job = await Job.findById(application.jobId);
  const targetStage = job?.pipeline?.stages.find(
    (s: { _id: mongoose.Types.ObjectId }) => String(s._id) === input.stageId
  );
  if (!targetStage) {
    throw new AppError(404, 'STAGE_NOT_FOUND', 'Pipeline stage not found');
  }

  const previousStageName = application.currentStage?.stageName ?? null;

  application.currentStage = {
    stageId: targetStage._id,
    stageName: targetStage.name,
    assignedAt: new Date(),
    assignedBy: new mongoose.Types.ObjectId(input.movedBy),
  };
  await application.save();

  createLog({
    action: 'stage_changed',
    resourceType: 'application',
    resourceId: id,
    relatedType: 'candidate',
    relatedId: String(application.candidateId),
    metadata: { from: previousStageName, to: targetStage.name },
    performedBy: input.movedBy,
  });

  const result = application.toSafeObject();
  emitToAts('applications', 'application:updated', result);
  return result;
};

export const hireApplication = async (
  id: string,
  input: HireApplicationInput
): Promise<IApplication> => {
  const application = await Application.findById(id);
  if (!application) {
    throw new AppError(404, 'APPLICATION_NOT_FOUND', 'Application not found');
  }
  if (application.phase !== 'approved') {
    throw new AppError(
      400,
      'APPLICATION_INVALID_PHASE',
      'Can only hire candidates that are in pipeline'
    );
  }

  application.phase = 'hired';
  application.hiredAt = new Date();
  application.hiredBy = new mongoose.Types.ObjectId(input.hiredBy);
  await application.save();

  await candidateService.updateCandidateStatus(
    String(application.candidateId),
    'hired',
    input.hiredBy
  );

  // CRM access is no longer given on hire: an admin gives it from the hired
  // VA with "Give CRM Portal Access", choosing the work or personal email.
  // The assignment linking them to the client is made now, without any email.
  // The hire is saved, so a problem here is logged and never fails it.
  try {
    const result = await createAssignmentForHire(application, input.hiredBy);
    if ('skipped' in result) {
      logger.info(`No CRM assignment for hire ${id}: ${result.skipped}`);
    }
  } catch (error) {
    logger.error(`Failed to create the CRM assignment for hire ${id}`, {
      error: (error as Error).message,
    });
  }

  createLog({
    action: 'hired',
    resourceType: 'application',
    resourceId: id,
    relatedType: 'candidate',
    relatedId: String(application.candidateId),
    performedBy: input.hiredBy,
  });

  const result = application.toSafeObject();
  emitToAts('applications', 'application:updated', result);
  emitToAts('applications', 'application:phaseChanged', {
    _id: result._id,
    phase: 'hired',
  });
  await cancelUpcomingInterviews(id, input.hiredBy);
  return result;
};

/** The hire as it was before an edit. */
const hireSnapshot = (a: HireRecord): HireRecord => ({
  _id: a._id,
  candidateId: a.candidateId,
  clientId: a.clientId,
  jobId: a.jobId,
  hiredAt: a.hiredAt,
  createdAt: a.createdAt,
  officeHours: a.officeHours,
});

/** The hire edit is saved, so a CRM problem is logged and never fails it. */
async function carryHireChangeToCrm(
  before: HireRecord,
  after: HireRecord
): Promise<void> {
  try {
    await syncAssignmentWithHire(before, after);
  } catch (error) {
    logger.error(`Failed to update the CRM assignment of hire ${after._id}`, {
      error: (error as Error).message,
    });
  }
}

/**
 * Corrects the day a VA was hired for this job (e.g. a hire recorded on the
 * day it was entered, not the day they started). Tenure is counted from it.
 */
export const updateHireDate = async (
  id: string,
  day: string,
  updatedBy: string
): Promise<IApplication> => {
  const application = await Application.findById(id);
  if (!application) {
    throw new AppError(404, 'APPLICATION_NOT_FOUND', 'Application not found');
  }
  if (application.phase !== 'hired') {
    throw new AppError(
      400,
      'APPLICATION_INVALID_PHASE',
      'Only a hire record has a hire date'
    );
  }
  const hiredAt = parseHireDay(day);
  if (!hiredAt) {
    throw new AppError(400, 'VALIDATION_ERROR', 'Enter a valid date');
  }
  const problem = hireDayProblem(hiredAt);
  if (problem) throw new AppError(400, 'VALIDATION_ERROR', problem);

  const before = application.hiredAt ?? null;
  if (before && formatHireDay(before) === formatHireDay(hiredAt)) {
    return application.toSafeObject();
  }

  const previous = hireSnapshot(application);
  application.hiredAt = hiredAt;
  application.updatedBy = new mongoose.Types.ObjectId(updatedBy);
  await application.save();
  await carryHireChangeToCrm(previous, application);

  const job = await Job.findById(application.jobId).select('title');
  createLog({
    action: 'updated',
    resourceType: 'candidate',
    resourceId: String(application.candidateId),
    relatedType: 'application',
    relatedId: id,
    metadata: {
      changes: [
        `Hire date${job ? ` for "${job.title}"` : ''} changed from ${formatHireDay(before)} to ${formatHireDay(hiredAt)}`,
      ],
    },
    performedBy: updatedBy,
  });

  const result = application.toSafeObject();
  emitToAts('applications', 'application:updated', result);
  return result;
};

/**
 * Sets a hire record's employment type and/or office hours. A field left out
 * is kept; null clears it.
 */
export const updateWorkSchedule = async (
  id: string,
  input: {
    employmentType?: EmploymentType | null;
    officeHours?: unknown;
  },
  updatedBy: string
): Promise<IApplication> => {
  const application = await Application.findById(id);
  if (!application) {
    throw new AppError(404, 'APPLICATION_NOT_FOUND', 'Application not found');
  }
  if (application.phase !== 'hired') {
    throw new AppError(
      400,
      'APPLICATION_INVALID_PHASE',
      'Only a hire record has a work schedule'
    );
  }

  const changes: string[] = [];
  const previous = hireSnapshot(application);

  if (input.employmentType !== undefined) {
    const before = (application.employmentType ?? null) as EmploymentType | null;
    if (before !== input.employmentType) {
      changes.push(
        `Employment type changed from ${describeEmploymentType(before)} to ${describeEmploymentType(input.employmentType)}`
      );
      application.employmentType = input.employmentType;
    }
  }

  if (input.officeHours !== undefined) {
    let next: OfficeHours | null = null;
    if (input.officeHours !== null) {
      const r = normalizeOfficeHours(input.officeHours);
      if ('error' in r) throw new AppError(400, 'VALIDATION_ERROR', r.error);
      next = r.value;
    }
    const before = (application.officeHours ?? null) as OfficeHours | null;
    const beforeText = describeOfficeHours(before);
    const nextText = describeOfficeHours(next);
    if (beforeText !== nextText || (before?.note ?? null) !== (next?.note ?? null)) {
      changes.push(
        beforeText === nextText
          ? 'Office hours note updated'
          : `Office hours changed from ${beforeText} to ${nextText}`
      );
      application.officeHours = next;
    }
  }

  if (changes.length === 0) return application.toSafeObject();

  application.updatedBy = new mongoose.Types.ObjectId(updatedBy);
  await application.save();
  await carryHireChangeToCrm(previous, application);

  const job = await Job.findById(application.jobId).select('title');
  createLog({
    action: 'updated',
    resourceType: 'candidate',
    resourceId: String(application.candidateId),
    relatedType: 'application',
    relatedId: id,
    metadata: {
      changes: job ? changes.map(c => `${c} (${job.title})`) : changes,
    },
    performedBy: updatedBy,
  });

  const result = application.toSafeObject();
  emitToAts('applications', 'application:updated', result);
  return result;
};

export const updateApplicationNotes = async (
  id: string,
  notes: string,
  updatedBy: string
): Promise<IApplication> => {
  const application = await Application.findById(id);
  if (!application) {
    throw new AppError(404, 'APPLICATION_NOT_FOUND', 'Application not found');
  }

  application.notes = notes;
  application.updatedBy = new mongoose.Types.ObjectId(updatedBy);
  await application.save();

  createLog({
    action: 'notes_updated',
    resourceType: 'application',
    resourceId: id,
    relatedType: 'candidate',
    relatedId: String(application.candidateId),
    performedBy: updatedBy,
  });

  const result = application.toSafeObject();
  emitToAts('applications', 'application:updated', result);
  return result;
};

export const updateApplicationAiScore = async (
  id: string,
  aiScore: {
    score: number;
    recommendation: string;
    summary: string;
    strengths: string[];
    concerns: string[];
  }
): Promise<IApplication> => {
  const application = await Application.findById(id);
  if (!application) {
    throw new AppError(404, 'APPLICATION_NOT_FOUND', 'Application not found');
  }

  application.aiScore = aiScore;
  application.markModified('aiScore');
  await application.save();

  createLog({
    action: 'ai_score_updated',
    resourceType: 'application',
    resourceId: id,
    relatedType: 'candidate',
    relatedId: String(application.candidateId),
    metadata: { score: aiScore.score, recommendation: aiScore.recommendation },
  });

  const result = application.toSafeObject();
  emitToAts('applications', 'application:updated', result);
  return result;
};

export const updateAiValidation = async (
  id: string,
  aiValidation: {
    isValid: boolean;
    score: number;
    reason: string;
  }
): Promise<IApplication> => {
  const application = await Application.findById(id);
  if (!application) {
    throw new AppError(404, 'APPLICATION_NOT_FOUND', 'Application not found');
  }

  application.aiValidation = {
    ...aiValidation,
    completedAt: new Date(),
  };
  application.markModified('aiValidation');
  await application.save();

  createLog({
    action: 'ai_validation_updated',
    resourceType: 'application',
    resourceId: id,
    relatedType: 'candidate',
    relatedId: String(application.candidateId),
    metadata: {
      isValid: aiValidation.isValid,
      score: aiValidation.score,
      reason: aiValidation.reason,
    },
  });

  // AI validation runs in a background job, so without an emit an already-open
  // client never sees the result land. Every other write in this file emits;
  // this one was the exception, which is why the candidates list used to work
  // around it by re-fetching rows that lacked validation data.
  const result = application.toSafeObject();
  emitToAts('applications', 'application:updated', result);
  return result;
};

export const getAllApplications = (
  filters: Parameters<typeof loadGetAllApplications>[0]
): ReturnType<typeof loadGetAllApplications> =>
  cachedList('applications', ['applications', 'candidates', 'jobs', 'clients'], filters, () =>
    loadGetAllApplications(filters)
  );
