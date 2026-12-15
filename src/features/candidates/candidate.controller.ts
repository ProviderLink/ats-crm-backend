import * as Sentry from '@sentry/node';
import { Request, Response } from 'express';
import {
  deleteFromCloudinary,
  uploadToCloudinary,
} from '../../config/cloudinary';
import { queueAiRecheck, runCandidateScoring } from '../../jobs';
import AppError from '../../shared/utils/AppError';
import catchAsync from '../../shared/utils/catchAsync';
import { extractResumeText } from '../../shared/utils/extract-resume-text';
import {
  contentTypeFor,
  serverFetchUrl,
  type CandidateFileKind,
} from '../../shared/utils/candidateFiles';
import logger from '../../shared/utils/logger';
import { parseResumeTextWithAI } from '../../shared/utils/parseResumeWithAI';
import { takePublicAiSlot } from '../../shared/utils/publicAiBudget';
import type { ICandidateParsedData } from './candidate.types';
import { sendSuccess } from '../../shared/utils/response';
import * as applicationService from '../applications/application.service';
import { getJobById } from '../jobs/job.service';
import * as candidateService from './candidate.service';
import Candidate from './candidate.model';
import * as tableService from './candidate.table.service';
import {
  assertCandidateVisible,
  assignedCandidateIds,
  limitToScope,
} from '../../shared/utils/candidateScope';
import { setCandidateWorkEmail } from '../users/vaEmail.service';

export const getAllCandidates = catchAsync(
  async (req: Request, res: Response) => {
    const {
      status,
      inTalentPool: inTalentPoolStr,
      eligibilityStatus: eligibilityStatusStr,
      search,
      tags: tagsStr,
      page,
      limit,
      includeIneligible: includeIneligibleStr,
      ids: idsStr,
      slim: slimStr,
    } = req.query as Record<string, string | undefined>;

    const inTalentPool =
      inTalentPoolStr !== undefined ? inTalentPoolStr === 'true' : undefined;

    // Only an admin may see permanently ineligible candidates, so the flag
    // that adds them to the list is ignored for everyone else.
    const includeIneligible =
      includeIneligibleStr !== undefined && req.user!.roles.includes('admin')
        ? includeIneligibleStr === 'true'
        : undefined;

    // Only the two enum values are meaningful; anything else is ignored rather
    // than passed through as an unmatchable filter.
    const eligibilityStatus =
      eligibilityStatusStr === 'eligible' ||
      eligibilityStatusStr === 'permanently_ineligible'
        ? eligibilityStatusStr
        : undefined;

    // Mirror the admin gate on GET /:id — permanently-ineligible candidate
    // records must not be readable through the list endpoint either.
    if (
      eligibilityStatus === 'permanently_ineligible' &&
      !req.user!.roles.includes('admin')
    ) {
      throw new AppError(
        403,
        'CANDIDATE_PERMANENTLY_INELIGIBLE',
        'This candidate is permanently ineligible'
      );
    }

    // Lookup by id: only well-formed ObjectIds are queried; the page size
    // follows the id count so a lookup is never silently truncated.
    const ids =
      idsStr !== undefined
        ? idsStr
            .split(',')
            .map(i => i.trim())
            .filter(i => /^[a-f\d]{24}$/i.test(i))
            .slice(0, 500)
        : undefined;

    const tags =
      tagsStr !== undefined
        ? tagsStr
            .split(',')
            .map(t => t.trim())
            .filter(Boolean)
        : undefined;

    // A restricted user (interviewer) only sees their assigned candidates.
    const scope = await assignedCandidateIds(req.user!);

    const result = await candidateService.getAllCandidates({
      status,
      inTalentPool,
      eligibilityStatus,
      search,
      tags,
      page: page !== undefined ? Number(page) : undefined,
      limit:
        limit !== undefined
          ? Number(limit)
          : ids !== undefined
            ? Math.max(ids.length, 1)
            : undefined,
      includeIneligible,
      ids: limitToScope(ids, scope),
      slim: slimStr === '1' || slimStr === 'true',
    });

    sendSuccess(res, result.candidates, 'Candidates retrieved', 200, {
      total: result.total,
      page: result.page,
      limit: result.limit,
      totalPages: result.totalPages,
    });
  }
);

const TABLE_TABS = ['pending', 'approved', 'hired'] as const;
const TABLE_SORTS = [
  'newest',
  'oldest',
  'a_z',
  'z_a',
  'highest_score',
  'lowest_score',
] as const;

async function parseTableQuery(
  req: Request
): Promise<tableService.TableQuery> {
  const { tab, jobId, q, sort, page, limit } = req.query as Record<
    string,
    string | undefined
  >;
  return {
    tab: (TABLE_TABS as readonly string[]).includes(tab ?? '')
      ? (tab as tableService.TableTab)
      : 'pending',
    jobId: jobId || undefined,
    q: q || undefined,
    sort: (TABLE_SORTS as readonly string[]).includes(sort ?? '')
      ? (sort as tableService.TableSort)
      : 'newest',
    page: Math.max(1, Number(page) || 1),
    limit: Math.min(100, Math.max(1, Number(limit) || 20)),
    // A restricted user (interviewer) only sees their assigned candidates.
    allowedIds: await assignedCandidateIds(req.user!),
  };
}

export const getCandidateTable = catchAsync(
  async (req: Request, res: Response) => {
    const result = await tableService.getCandidateTable(
      await parseTableQuery(req)
    );
    sendSuccess(res, result.candidates, 'Candidates retrieved', 200, {
      total: result.total,
      page: result.page,
      limit: result.limit,
      totalPages: result.totalPages,
      counts: result.counts,
    });
  }
);

export const getCandidateTableIds = catchAsync(
  async (req: Request, res: Response) => {
    const { ids } = await tableService.resolveTable(
      await parseTableQuery(req)
    );
    sendSuccess(res, ids, 'Candidate ids retrieved');
  }
);

export const getCandidateById = catchAsync(
  async (req: Request, res: Response) => {
    const { id } = req.params;
    await assertCandidateVisible(req.user!, id);
    const candidate = await candidateService.getCandidateById(id, false);

    // Permanently ineligible candidates — admin-only access
    if (
      candidate.eligibilityStatus === 'permanently_ineligible' &&
      !req.user!.roles.includes('admin')
    ) {
      throw new AppError(
        403,
        'CANDIDATE_PERMANENTLY_INELIGIBLE',
        'This candidate is permanently ineligible'
      );
    }

    sendSuccess(res, candidate, 'Candidate retrieved', 200);
  }
);

/**
 * GET /:id/files/:kind — stream a candidate's resume or portfolio file to a
 * signed-in user who may read the candidate. The file itself is private in
 * Cloudinary; this is the only way to open it.
 */
export const getCandidateFile = catchAsync(
  async (req: Request, res: Response) => {
    const { id, kind } = req.params as { id: string; kind: CandidateFileKind };
    await assertCandidateVisible(req.user!, id);
    const candidate = await Candidate.findById(id).select(
      'resumeUrl resumeOriginalName portfolioFileUrl portfolioFileName eligibilityStatus'
    );
    if (!candidate) {
      throw new AppError(404, 'CANDIDATE_NOT_FOUND', 'Candidate not found');
    }

    // Same rule as reading the candidate: permanently ineligible is admin-only.
    if (
      candidate.eligibilityStatus === 'permanently_ineligible' &&
      !req.user!.roles.includes('admin')
    ) {
      throw new AppError(
        403,
        'CANDIDATE_PERMANENTLY_INELIGIBLE',
        'This candidate is permanently ineligible'
      );
    }

    const stored =
      kind === 'resume' ? candidate.resumeUrl : candidate.portfolioFileUrl;
    const filename =
      (kind === 'resume'
        ? candidate.resumeOriginalName
        : candidate.portfolioFileName) || kind;
    const fetchUrl = serverFetchUrl(stored);
    if (!fetchUrl) {
      throw new AppError(404, 'FILE_NOT_FOUND', 'File not found');
    }

    const upstream = await fetch(fetchUrl, {
      signal: AbortSignal.timeout(20_000),
    }).catch(() => null);
    if (!upstream?.ok) {
      logger.error('Candidate file download failed', {
        candidateId: id,
        kind,
        status: upstream?.status,
      });
      throw new AppError(404, 'FILE_NOT_FOUND', 'File not found');
    }
    const body = Buffer.from(await upstream.arrayBuffer());

    res.set({
      'Content-Type': contentTypeFor(filename),
      'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(filename)}`,
      'Cache-Control': 'private, no-store',
      'X-Content-Type-Options': 'nosniff',
    });
    res.status(200).send(body);
  }
);

export const createCandidate = catchAsync(
  async (req: Request, res: Response) => {
    if (!req.file) {
      throw new AppError(400, 'VALIDATION_ERROR', 'Resume file is required');
    }
    const { jobId, ...body } = req.body;
    const createdBy = req.user!._id;

    // Check the job before anything is uploaded or saved.
    const job = jobId ? await getJobById(jobId) : null;
    if (jobId && !job) {
      throw new AppError(404, 'JOB_NOT_FOUND', 'Job not found');
    }
    if (job && (job.status === 'draft' || job.status === 'closed')) {
      throw new AppError(
        400,
        'JOB_NOT_ASSIGNABLE',
        'Candidates cannot be assigned to a draft or closed job'
      );
    }

    // Extract raw text from uploaded PDF/DOCX for AI parsing
    const resumeRawText = await extractResumeText(
      req.file.buffer,
      req.file.mimetype
    );

    const { url } = await uploadToCloudinary(req.file, 'resumes');
    const candidate = await candidateService.createCandidate(
      {
        ...body,
        resumeUrl: url,
        resumeOriginalName: req.file.originalname,
        resumeRawText,
        source: 'internal_upload',
      },
      createdBy
    );

    if (job) {
      // Create and assign together: if the assign fails, remove the new
      // candidate so nothing is left half-imported and a retry works.
      const candidateId = candidate._id.toString();
      try {
        await applicationService.createApplication({
          candidateId,
          jobId,
          clientId: job.clientId,
          source: 'assigned',
          createdBy,
        });
      } catch (err) {
        await candidateService
          .discardNewCandidate(candidateId)
          .catch(cleanupErr =>
            logger.error('Failed to remove half-imported candidate', {
              candidateId,
              error: (cleanupErr as Error).message,
            })
          );
        throw err;
      }
      runCandidateScoring(candidateId, jobId);
    }

    sendSuccess(res, candidate, 'Candidate created', 201);
  }
);

export const updateCandidate = catchAsync(
  async (req: Request, res: Response) => {
    const { id } = req.params;
    const body = req.body;
    const updatedBy = req.user!._id;
    const candidate = await candidateService.updateCandidate(
      id,
      body,
      updatedBy
    );
    sendSuccess(res, candidate, 'Candidate updated', 200);
  }
);

export const updateWorkEmail = catchAsync(
  async (req: Request, res: Response) => {
    const candidate = await setCandidateWorkEmail(
      req.params.id,
      req.body.workEmail ?? null,
      req.user!._id
    );
    sendSuccess(res, candidate, 'Work email updated', 200);
  }
);

export const deleteCandidate = catchAsync(
  async (req: Request, res: Response) => {
    const { id } = req.params;
    const deletedBy = req.user!._id;
    const isAdmin = req.user!.roles.includes('admin');
    await candidateService.deleteCandidate(id, deletedBy, isAdmin);
    sendSuccess(res, { deleted: true }, 'Candidate deleted', 200);
  }
);

export const uploadAvatar = catchAsync(async (req: Request, res: Response) => {
  if (!req.file) {
    throw new AppError(400, 'VALIDATION_ERROR', 'No file provided');
  }
  const { id } = req.params;
  const updatedBy = req.user!._id;
  const candidate = await candidateService.getCandidateById(id);
  const { url } = await uploadToCloudinary(req.file, 'avatars');
  if (candidate.avatar) {
    const match = candidate.avatar.match(/\/upload\/(?:v\d+\/)?(.+)\.[^.]+$/);
    const publicId = match ? match[1] : null;
    if (publicId) {
      deleteFromCloudinary(publicId, 'image');
    }
  }
  const updatedCandidate = await candidateService.updateCandidate(
    id,
    { avatar: url },
    updatedBy
  );
  sendSuccess(res, updatedCandidate, 'Avatar uploaded', 200);
});

export const updateTalentPool = catchAsync(
  async (req: Request, res: Response) => {
    const { id } = req.params;
    const { action, notes } = req.body;
    const performedBy = req.user!._id;
    const candidate = await candidateService.updateTalentPool(
      id,
      action,
      notes,
      performedBy
    );
    sendSuccess(
      res,
      candidate,
      action === 'add' ? 'Added to talent pool' : 'Removed from talent pool',
      200
    );
  }
);

export const rejectCandidate = catchAsync(
  async (req: Request, res: Response) => {
    const { id } = req.params;
    const { rejectionReasonId, destination, internalNotes } = req.body;
    const performedBy = req.user!._id;
    const candidate = await candidateService.rejectCandidate(
      id,
      { rejectionReasonId, destination, internalNotes },
      performedBy
    );
    sendSuccess(res, candidate, 'Candidate rejected', 200);
  }
);

export const assignJob = catchAsync(async (req: Request, res: Response) => {
  const { id } = req.params;
  const { jobId, startStageId } = req.body;
  const updatedBy = req.user!._id;

  // Verify candidate exists
  const candidate = await candidateService.getCandidateById(id);
  if (!candidate) {
    throw new AppError(404, 'CANDIDATE_NOT_FOUND', 'Candidate not found');
  }

  // Permanently ineligible candidates cannot be assigned to jobs
  if (candidate.eligibilityStatus === 'permanently_ineligible') {
    throw new AppError(
      403,
      'CANDIDATE_PERMANENTLY_INELIGIBLE',
      'This candidate is permanently ineligible and cannot be assigned to a job'
    );
  }

  // Get job to determine clientId
  const job = await getJobById(jobId);
  if (!job) {
    throw new AppError(404, 'JOB_NOT_FOUND', 'Job not found');
  }
  if (job.status === 'draft' || job.status === 'closed') {
    throw new AppError(
      400,
      'JOB_NOT_ASSIGNABLE',
      'Candidates cannot be assigned to a draft or closed job'
    );
  }

  // Validate startStageId if provided
  if (startStageId && job.pipeline?.stages) {
    const stage = job.pipeline.stages.find(
      (s: any) => s._id.toString() === startStageId
    );
    if (!stage) {
      throw new AppError(
        400,
        'INVALID_STAGE',
        'The specified starting stage does not belong to this job pipeline'
      );
    }
  }

  // Create Application — the link between candidate and job.
  const application = await applicationService.createApplication({
    candidateId: id,
    jobId,
    clientId: job.clientId,
    source: 'assigned',
    createdBy: updatedBy,
  });

  // If a startStageId is provided, move to that stage (application is
  // already approved to the first stage by createApplication for 'assigned'
  // source). Otherwise, the first-stage assignment is left as-is.
  if (startStageId && job.pipeline?.stages) {
    const stage = job.pipeline.stages.find(
      (s: any) => s._id.toString() === startStageId
    );
    if (stage) {
      await applicationService.moveStage(application._id.toString(), {
        stageId: startStageId,
        movedBy: updatedBy.toString(),
      });
    }
  }

  // Trigger AI candidate scoring against this job (background)
  runCandidateScoring(id, jobId);

  // Assigning a pooled candidate to a job moves them out of the talent pool
  // and into the pipeline, so they are not listed in two places at once.
  const current = await candidateService.getCandidateById(id);
  if (current?.inTalentPool) {
    await candidateService.updateTalentPool(id, 'remove', undefined, updatedBy);
  }

  sendSuccess(
    res,
    { candidateId: id, jobId, applicationId: application._id, assigned: true },
    'Candidate assigned to job',
    201
  );
});

/**
 * Change the job on an existing application.
 *
 * `jobId` is part of the unique `(candidateId, jobId)` index and is re-read by
 * every stage operation, so it is never mutated in place. A job change is a
 * composite action: close the current application, then create one for the
 * target job. Both halves are done here so the UI cannot apply only one.
 */
export const changeJob = catchAsync(async (req: Request, res: Response) => {
  const { id } = req.params;
  const { applicationId, targetJobId, startStageId } = req.body;
  const updatedBy = req.user!._id;

  const candidate = await candidateService.getCandidateById(id);
  if (!candidate) {
    throw new AppError(404, 'CANDIDATE_NOT_FOUND', 'Candidate not found');
  }
  if (candidate.eligibilityStatus === 'permanently_ineligible') {
    throw new AppError(
      403,
      'CANDIDATE_PERMANENTLY_INELIGIBLE',
      'This candidate is permanently ineligible and cannot be assigned to a job'
    );
  }

  const currentApplication =
    await applicationService.getApplicationById(applicationId);
  if (String(currentApplication.candidateId) !== id) {
    throw new AppError(
      400,
      'APPLICATION_CANDIDATE_MISMATCH',
      'This application does not belong to the given candidate'
    );
  }
  if (
    currentApplication.phase !== 'pending' &&
    currentApplication.phase !== 'approved'
  ) {
    throw new AppError(
      400,
      'APPLICATION_INVALID_PHASE',
      'Only a pending or approved application can be moved to another job'
    );
  }

  if (String(currentApplication.jobId) === targetJobId) {
    throw new AppError(
      400,
      'APPLICATION_SAME_JOB',
      'The candidate is already on this job'
    );
  }

  const targetJob = await getJobById(targetJobId);
  if (!targetJob) {
    throw new AppError(404, 'JOB_NOT_FOUND', 'Target job not found');
  }
  if (targetJob.status !== 'open') {
    throw new AppError(
      400,
      'JOB_CLOSED',
      'The target job is not open for assignments'
    );
  }

  // Refuse when they already hold an application for the target job, rather
  // than letting the unique index throw a raw duplicate-key error.
  const existing = await applicationService.findApplication(id, targetJobId);
  if (existing) {
    throw new AppError(
      409,
      'CANDIDATE_ALREADY_APPLIED',
      'Candidate already has an application for this job'
    );
  }

  // Validate the target pipeline up front, before anything is mutated.
  // createApplication rejects an 'assigned' application when the job has no
  // pipeline, and doing that after closing the current application would leave
  // the candidate in no pipeline at all — invisible in every tab.
  if (!targetJob.pipeline || targetJob.pipeline.stages.length === 0) {
    throw new AppError(
      422,
      'APPLICATION_NO_PIPELINE',
      'The target job must have a pipeline before a candidate can be moved to it'
    );
  }

  if (startStageId) {
    const stage = targetJob.pipeline.stages.find(
      (s: { _id: { toString(): string } }) => s._id.toString() === startStageId
    );
    if (!stage) {
      throw new AppError(
        400,
        'INVALID_STAGE',
        'The specified starting stage does not belong to this job pipeline'
      );
    }
  }

  // Create the new application FIRST. Every remaining failure mode is a
  // validation error that has already been ruled out above, so if this throws
  // nothing has changed yet and the candidate keeps their current job.
  const application = await applicationService.createApplication({
    candidateId: id,
    jobId: targetJobId,
    clientId: targetJob.clientId,
    source: 'assigned',
    createdBy: updatedBy,
  });

  // Then close the current application — a move, not a rejection, so no
  // destination is applied to the candidate. If this fails (a DB write error,
  // since the phase is already validated) roll the new application back,
  // otherwise the candidate would sit on two live pipelines.
  try {
    await applicationService.rejectApplication(currentApplication._id, {
      rejectedBy: updatedBy,
      isJobMove: true,
      movedToJobTitle: targetJob.title,
      reason: `Moved to ${targetJob.title}`,
    });
  } catch (err) {
    await applicationService.removeApplicationById(application._id.toString());
    throw err;
  }

  if (startStageId) {
    await applicationService.moveStage(application._id.toString(), {
      stageId: startStageId,
      movedBy: updatedBy.toString(),
    });
  }

  runCandidateScoring(id, targetJobId);

  // The candidate now belongs to the new job.
  await candidateService.updateAppliedJob(id, targetJobId, updatedBy);

  const current = await candidateService.getCandidateById(id);
  if (current?.inTalentPool) {
    await candidateService.updateTalentPool(id, 'remove', undefined, updatedBy);
  }

  sendSuccess(
    res,
    {
      candidateId: id,
      applicationId: application._id,
      closedApplicationId: currentApplication._id,
      jobId: targetJobId,
      changed: true,
    },
    'Candidate moved to the new job',
    201
  );
});

export const approveCandidate = catchAsync(
  async (req: Request, res: Response) => {
    const { id } = req.params;
    const bodyJobId: string | undefined = req.body.jobId;
    const updatedBy = req.user!._id;

    // Verify candidate exists
    const candidate = await candidateService.getCandidateById(id);
    if (!candidate) {
      throw new AppError(404, 'CANDIDATE_NOT_FOUND', 'Candidate not found');
    }

    // A returning applicant (approved, hired or pooled) holds a pending
    // application for the job they applied to: approving them approves that
    // application.
    const pendingJobId = bodyJobId || candidate.appliedJobId;
    const pendingApplication = pendingJobId
      ? await applicationService.findApplication(id, pendingJobId)
      : null;
    if (
      pendingApplication?.phase === 'pending' &&
      candidate.eligibilityStatus !== 'permanently_ineligible'
    ) {
      const approved = await applicationService.approveApplication(
        String(pendingApplication._id),
        { approvedBy: updatedBy.toString() }
      );
      sendSuccess(
        res,
        {
          candidateId: id,
          jobId: pendingJobId,
          applicationId: approved._id,
          approved: true,
        },
        'Candidate approved',
        200
      );
      return;
    }

    // Only pending candidates can be approved
    if (candidate.status !== 'pending') {
      throw new AppError(
        400,
        'CANDIDATE_ALREADY_REVIEWED',
        'This candidate has already been reviewed'
      );
    }

    // Permanently ineligible candidates cannot be approved into the pipeline
    if (candidate.eligibilityStatus === 'permanently_ineligible') {
      throw new AppError(
        403,
        'CANDIDATE_PERMANENTLY_INELIGIBLE',
        'This candidate is permanently ineligible and cannot be approved into the pipeline'
      );
    }

    // Determine jobId — prefer body param, fall back to the candidate's appliedJobId
    // (set when candidate applied via public job page)
    const jobId = bodyJobId || candidate.appliedJobId;
    if (!jobId) {
      throw new AppError(
        400,
        'VALIDATION_ERROR',
        'No job specified — this candidate did not apply via a job posting'
      );
    }

    // Get job to determine clientId
    const job = await getJobById(jobId);
    if (!job) {
      throw new AppError(404, 'JOB_NOT_FOUND', 'Job not found');
    }

    // Create Application — the link between candidate and job. This runs
    // BEFORE the status change: it can be refused (e.g. the job is closed),
    // and a candidate already flipped to 'approved' would then be left with no
    // application and vanish from every tab.
    const application = await applicationService.createApplication({
      candidateId: id,
      jobId,
      clientId: job.clientId,
      source: 'direct_apply',
      createdBy: updatedBy,
    });

    // Change candidate status to approved
    await candidateService.updateCandidateStatus(id, 'approved', updatedBy);

    // Immediately approve the application so the candidate lands in the
    // pipeline at the job's first stage (In Pipeline tab) rather than
    // staying in a 'pending' limbo state with no stage assigned.
    if (job.pipeline && job.pipeline.stages.length > 0) {
      await applicationService.approveApplication(application._id.toString(), {
        approvedBy: updatedBy.toString(),
      });
    }

    logger.info(
      `Candidate ${id} approved for job ${jobId}, application: ${application._id}`
    );

    sendSuccess(
      res,
      {
        candidateId: id,
        jobId,
        applicationId: application._id,
        approved: true,
      },
      'Candidate approved',
      200
    );
  }
);

export const updateEligibility = catchAsync(
  async (req: Request, res: Response) => {
    const { id } = req.params;
    const { eligibilityStatus, reason } = req.body;
    const performedBy = req.user!._id;

    const candidate = await candidateService.updateCandidateEligibility(
      id,
      eligibilityStatus,
      reason,
      performedBy
    );
    sendSuccess(res, candidate, 'Candidate eligibility updated');
  }
);

export const markHiredIneligible = catchAsync(
  async (req: Request, res: Response) => {
    const { rejectionReasonId, internalNotes } = req.body;
    const candidate = await applicationService.markHiredIneligible(
      req.params.id,
      { rejectionReasonId, internalNotes },
      String(req.user!._id)
    );
    sendSuccess(res, candidate, 'Candidate marked permanently ineligible');
  }
);

export const restoreCandidate = catchAsync(
  async (req: Request, res: Response) => {
    const { id } = req.params;
    const { jobId } = req.body;
    const performedBy = req.user!._id;

    const job = await getJobById(jobId);
    if (!job) {
      throw new AppError(404, 'JOB_NOT_FOUND', 'Job not found');
    }

    const candidate = await candidateService.restoreCandidate(
      id,
      jobId,
      performedBy
    );
    sendSuccess(res, candidate, 'Candidate restored to review', 200);
  }
);

/**
 * AI parsing for anonymous visitors. It only saves the applicant typing, so
 * when the daily budget is spent or the AI fails they get an empty form to fill
 * in by hand and can still apply.
 */
async function parseResumeForVisitor(
  rawText: string
): Promise<ICandidateParsedData | null> {
  try {
    if (!(await takePublicAiSlot())) {
      logger.warn('Public AI budget spent for today; skipping resume parsing');
      return null;
    }
    return await parseResumeTextWithAI(rawText);
  } catch (error) {
    logger.error('Public resume parsing failed', {
      error: (error as Error).message,
    });
    Sentry.captureException(error);
    return null;
  }
}

export const publicParse = catchAsync(async (req: Request, res: Response) => {
  if (!req.file) {
    throw new AppError(400, 'VALIDATION_ERROR', 'Resume file is required');
  }

  logger.info(`Public parse resume: ${req.file.originalname}`);

  // Extract raw text from the uploaded PDF/DOCX (NO Cloudinary upload, NO DB save)
  const resumeRawText = await extractResumeText(
    req.file.buffer,
    req.file.mimetype
  );

  // Run AI parsing on the extracted text (stateless — no candidate saved)
  const parsedData = req.user
    ? await parseResumeTextWithAI(resumeRawText)
    : await parseResumeForVisitor(resumeRawText);

  logger.info(
    `Public parse complete: skills=${parsedData?.skills?.length ?? 0}, experience=${parsedData?.experience?.length ?? 0}`
  );

  sendSuccess(res, parsedData, 'Resume parsed successfully');
});

export const publicUploadAndParse = catchAsync(
  async (req: Request, res: Response) => {
    if (!req.file) {
      throw new AppError(400, 'VALIDATION_ERROR', 'Resume file is required');
    }

    const body = req.body;

    logger.info(
      `Public upload-and-parse: ${body.firstName} ${body.lastName} (${body.email})`
    );

    // Extract raw text from the uploaded PDF/DOCX (image-based PDFs are
    // rejected here — thrown as FILE_IMAGE_BASED_PDF).
    const resumeRawText = await extractResumeText(
      req.file.buffer,
      req.file.mimetype
    );

    // Parse with AI — stateless: NO candidate is created or saved here, and
    // NO Cloudinary upload happens here. The resume is uploaded to Cloudinary
    // only on final submit (POST /jobs/:id/apply) so abandoned applications
    // don't leave orphan files consuming storage.
    const parsedData = await parseResumeForVisitor(resumeRawText);

    logger.info(
      `Public upload-and-parse complete: skills=${parsedData?.skills?.length ?? 0}, experience=${parsedData?.experience?.length ?? 0}`
    );

    sendSuccess(
      res,
      {
        resumeOriginalName: req.file.originalname,
        resumeRawText,
        parsedData,
      },
      'Resume parsed successfully',
      201
    );
  }
);

/**
 * Re-read the stored resume (with AI for scanned PDFs) and re-run parsing,
 * validation and scoring. Runs in the background; results arrive over the
 * realtime `candidate:updated` / `application:updated` events.
 */
export const recheckCandidateAi = catchAsync(
  async (req: Request, res: Response) => {
    const queued = queueAiRecheck(
      await recheckableIds([req.params.id], req.user!.roles)
    );
    if (queued === 0 && !(await Candidate.exists({ _id: req.params.id }))) {
      throw new AppError(404, 'CANDIDATE_NOT_FOUND', 'Candidate not found');
    }
    sendSuccess(res, { queued }, 'AI re-check started', 202);
  }
);

/** Bulk version of `recheckCandidateAi`. */
export const recheckCandidatesAi = catchAsync(
  async (req: Request, res: Response) => {
    const { ids } = req.body as { ids: string[] };
    const queued = queueAiRecheck(await recheckableIds(ids, req.user!.roles));
    sendSuccess(res, { queued }, 'AI re-check started', 202);
  }
);

/** Existing candidates the user may see (ineligible ones are admin-only). */
async function recheckableIds(ids: string[], roles: string[]): Promise<string[]> {
  const filter: Record<string, unknown> = { _id: { $in: ids } };
  if (!roles.includes('admin')) {
    filter.eligibilityStatus = { $ne: 'permanently_ineligible' };
  }
  const found = await Candidate.find(filter).select('_id').lean();
  return found.map(c => String(c._id));
}
