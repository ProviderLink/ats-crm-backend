import { emitToCrm } from '../../sockets';
import logger from '../../shared/utils/logger';
import { createLog } from '../activity-logs/activityLog.service';
import Assignment, {
  type IAssignmentDocument,
} from '../assignments/assignment.model';
import { closeCheckins } from '../survey-reminders/surveyReminder.service';
import User from './user.model';
import { revokeCrmAccess } from './user.service';

/**
 * Closes the CRM for a VA who has left: their login is turned off and their
 * open assignments end today, so nobody waits for their reports any more.
 *
 * Safe to run again: whatever is already closed is skipped.
 */
export async function closeCrmForVa(
  candidateId: string,
  performedBy: string | null
): Promise<void> {
  await turnOffLogins({ candidateRef: candidateId }, 'va', performedBy);

  const open = await Assignment.find({
    candidateId,
    status: { $in: ['active', 'on_hold'] },
  });
  const now = new Date();
  for (const assignment of open) {
    assignment.status = 'ended';
    // An end date still to come no longer holds; an earlier one is kept.
    if (!assignment.endDate || assignment.endDate > now) {
      assignment.endDate = now;
    }
    await saveAssignment(assignment, 'va_left', performedBy);
    await closeCheckins(String(assignment._id));
  }
}

/**
 * Closes the CRM for a client that is no longer active: their logins are
 * turned off and active assignments go on hold. On hold can be undone if the
 * client comes back; an ended assignment cannot.
 */
export async function closeCrmForClient(
  clientId: string,
  performedBy: string | null
): Promise<void> {
  await turnOffLogins({ clientRef: clientId }, 'client', performedBy);

  const active = await Assignment.find({ clientId, status: 'active' });
  for (const assignment of active) {
    assignment.status = 'on_hold';
    await saveAssignment(assignment, 'client_inactive', performedBy);
  }
}

/**
 * Turning off a login closes the whole account, so an account that also
 * belongs to the team (admin, recruiter…) is left for an admin to decide.
 */
async function turnOffLogins(
  owner: { candidateRef: string } | { clientRef: string },
  onlyRole: 'va' | 'client',
  performedBy: string | null
): Promise<void> {
  const logins = await User.find({ ...owner, isActive: true }).select('roles');
  for (const login of logins) {
    if (!login.roles.every(role => role === onlyRole)) {
      logger.warn(`CRM login ${login._id} left on: it is also a team account`);
      continue;
    }
    await revokeCrmAccess(String(login._id), performedBy);
  }
}

async function saveAssignment(
  assignment: IAssignmentDocument,
  reason: 'va_left' | 'client_inactive',
  performedBy: string | null
): Promise<void> {
  await assignment.save();
  createLog({
    action: assignment.status === 'ended' ? 'ended' : 'status_changed',
    resourceType: 'assignment',
    resourceId: String(assignment._id),
    relatedType: 'candidate',
    relatedId: String(assignment.candidateId),
    metadata: {
      reason,
      ...(assignment.status === 'on_hold'
        ? { from: 'active', to: 'on_hold' }
        : {}),
    },
    performedBy,
  });
  try {
    emitToCrm('assignments', 'assignment:updated', assignment.toSafeObject());
  } catch (error) {
    logger.error('Failed to emit assignment:updated', { error });
  }
}
