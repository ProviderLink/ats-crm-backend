import mongoose from 'mongoose';
import { getCompanyTimezone } from '../../shared/utils/companyTimezone';
import logger from '../../shared/utils/logger';
import { formatDateKey } from '../../shared/utils/timezone';
import { emitToCrm } from '../../sockets';
import { createLog } from '../activity-logs/activityLog.service';
import { parseHireDay } from '../applications/hireDate';
import { weeklyHoursOf, type OfficeHours } from '../applications/workSchedule';
import Candidate from '../candidates/candidate.model';
import Client from '../clients/client.model';
import Job from '../jobs/job.model';
import { createAssignmentReminders } from '../survey-reminders/surveyReminder.service';
import User from '../users/user.model';
import Assignment, { type IAssignmentDocument } from './assignment.model';

/** Used until office hours are set on the hire, as in the CRM form. */
const DEFAULT_WEEKLY_HOURS = 40;
const MAX_SERVICE_TYPE = 100;

/** The parts of an ATS hire record an assignment is made from. */
export interface HireRecord {
  _id: unknown;
  candidateId: unknown;
  clientId: unknown;
  jobId: unknown;
  hiredAt?: Date | string | null;
  createdAt?: Date | string | null;
  officeHours?: unknown;
}

/** Hours a week for a hire: from its office hours, else full time. */
export function weeklyHoursForHire(officeHours: unknown): number {
  return (
    weeklyHoursOf((officeHours as OfficeHours | null | undefined) ?? null) ??
    DEFAULT_WEEKLY_HOURS
  );
}

/** Role, hours and start day of the assignment for a hire. */
export function assignmentDetailsFromHire(
  hire: Pick<HireRecord, 'hiredAt' | 'createdAt' | 'officeHours'>,
  jobTitle: string | null | undefined,
  timeZone: string
): { serviceType: string; weeklyHours: number; startDate: Date } {
  const hiredOn = new Date(hire.hiredAt ?? hire.createdAt ?? Date.now());
  return {
    serviceType:
      (jobTitle ?? '').trim().slice(0, MAX_SERVICE_TYPE).trim() ||
      'Virtual Assistant',
    weeklyHours: weeklyHoursForHire(hire.officeHours),
    // Noon UTC, like hire dates, so it is the same day in every office.
    startDate: parseHireDay(formatDateKey(hiredOn, timeZone)) ?? hiredOn,
  };
}

/**
 * Who manages a new assignment: whoever manages this client's latest one, else
 * the longest-standing account manager. An admin can change it in the CRM.
 */
async function defaultAccountManagerId(
  clientId: unknown
): Promise<mongoose.Types.ObjectId | null> {
  const latest = await Assignment.findOne({ clientId })
    .sort({ createdAt: -1 })
    .select('accountManagerId');
  if (latest) {
    const current = await User.exists({
      _id: latest.accountManagerId,
      isActive: true,
      roles: { $in: ['account_manager', 'admin'] },
    });
    if (current) return latest.accountManagerId;
  }
  const manager = await User.findOne({
    roles: 'account_manager',
    isActive: true,
  })
    .sort({ createdAt: 1 })
    .select('_id');
  return manager ? (manager._id as mongoose.Types.ObjectId) : null;
}

export type HireAssignmentResult =
  | { created: IAssignmentDocument }
  | { skipped: string };

/**
 * Creates the CRM assignment for an ATS hire. Nobody is emailed: the client
 * and the VA are invited only with their own "Give CRM access" buttons.
 *
 * Skipped when the VA already has an open assignment with this client, is no
 * longer eligible, the client is not active, or there is no account manager to
 * give it to.
 */
export async function createAssignmentForHire(
  hire: HireRecord,
  createdBy: string | null
): Promise<HireAssignmentResult> {
  const { candidateId, clientId } = hire;
  if (!clientId) return { skipped: 'the hire has no client' };

  const [candidate, client, open] = await Promise.all([
    Candidate.findById(candidateId).select('eligibilityStatus'),
    Client.findById(clientId).select('status'),
    Assignment.exists({
      candidateId,
      clientId,
      status: { $in: ['active', 'on_hold'] },
    }),
  ]);
  if (!candidate) return { skipped: 'the VA no longer exists' };
  if (candidate.eligibilityStatus === 'permanently_ineligible') {
    return { skipped: 'the VA is ineligible' };
  }
  if (client?.status !== 'active') return { skipped: 'the client is not active' };
  if (open) return { skipped: 'already has an open assignment' };

  const accountManagerId = await defaultAccountManagerId(clientId);
  if (!accountManagerId) return { skipped: 'there is no account manager' };

  const [job, timeZone] = await Promise.all([
    Job.findById(hire.jobId).select('title'),
    getCompanyTimezone(),
  ]);
  const assignment = await Assignment.create({
    candidateId,
    clientId,
    applicationId: hire._id,
    ...assignmentDetailsFromHire(hire, job?.title, timeZone),
    status: 'active',
    accountManagerId,
    createdBy: createdBy ? new mongoose.Types.ObjectId(createdBy) : null,
  });

  // A hire can be entered weeks late; check-ins already past are not chased.
  await createAssignmentReminders(
    String(assignment._id),
    assignment.startDate,
    String(accountManagerId),
    { skipPast: true }
  );

  createLog({
    action: 'created',
    resourceType: 'assignment',
    resourceId: String(assignment._id),
    relatedType: 'candidate',
    relatedId: String(candidateId),
    metadata: { source: 'ats_hire' },
    performedBy: createdBy,
  });
  announce('assignment:created', assignment);
  return { created: assignment };
}

/**
 * Carries a corrected hire date or office hours over to the hire's open
 * assignment. A value an admin has since changed in the CRM is left alone.
 */
export async function syncAssignmentWithHire(
  before: HireRecord,
  after: HireRecord
): Promise<void> {
  const assignment = await Assignment.findOne({
    applicationId: after._id,
    status: { $in: ['active', 'on_hold'] },
  });
  if (!assignment) return;

  const timeZone = await getCompanyTimezone();
  const was = assignmentDetailsFromHire(before, null, timeZone);
  const now = assignmentDetailsFromHire(after, null, timeZone);

  if (assignment.startDate.getTime() === was.startDate.getTime()) {
    assignment.startDate = now.startDate;
  }
  if (assignment.weeklyHours === was.weeklyHours) {
    assignment.weeklyHours = now.weeklyHours;
  }
  if (!assignment.isModified()) return;
  await assignment.save();
  announce('assignment:updated', assignment);
}

/** Tells open CRM screens. A socket problem must not undo a saved change. */
function announce(event: string, assignment: IAssignmentDocument): void {
  try {
    emitToCrm('assignments', event, assignment.toSafeObject());
  } catch (error) {
    logger.error(`Failed to emit ${event}`, { error });
  }
}
