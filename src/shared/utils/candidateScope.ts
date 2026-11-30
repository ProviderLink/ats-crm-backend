import mongoose from 'mongoose';
import Interview from '../../features/interviews/interview.model';
import AppError from './AppError';

/**
 * Which candidates a signed-in ATS user may see.
 *
 * Admins, hiring managers, recruiters and coordinators see every candidate, as
 * before. Everyone else who can read candidates (in practice the
 * "interviewer" role) sees only the candidates they are assigned to, which
 * means the candidates of any interview that lists them as an interviewer
 * and has not been cancelled.
 *
 * The rule is "no managing role" rather than "has the interviewer role", so a
 * user given candidate access in some other way is limited too (fails closed).
 */

/** ATS roles that see every candidate. */
const UNRESTRICTED_ROLES = ['admin', 'hiring_manager', 'recruiter', 'coordinator'];

interface ScopeUser {
  _id: string;
  roles: string[];
}

/** True when this user only sees their assigned candidates. */
export function isCandidateScoped(user: ScopeUser): boolean {
  const roles = user.roles ?? [];
  return !roles.some(role => UNRESTRICTED_ROLES.includes(role));
}

/**
 * The ids (as strings) of the candidates this user may see, or `undefined`
 * when they may see every candidate.
 */
export async function assignedCandidateIds(
  user: ScopeUser
): Promise<string[] | undefined> {
  if (!isCandidateScoped(user)) return undefined;
  if (!mongoose.isValidObjectId(user._id)) return [];
  // A cancelled interview no longer counts (it cannot be edited, so nobody
  // could otherwise take the interviewer off it). Completed and no-show ones
  // still count, so the interviewer can write or finish their scorecard.
  const ids = await Interview.distinct('candidateId', {
    interviewerIds: new mongoose.Types.ObjectId(user._id),
    status: { $ne: 'cancelled' },
  });
  return ids.map(String);
}

/**
 * Combine a caller-requested id list with the user's scope.
 * - no scope  → the request as is (`undefined` means "no id filter")
 * - no request → the scope
 * - both       → only the ids in both
 */
export function limitToScope(
  requested: string[] | undefined,
  scope: string[] | undefined
): string[] | undefined {
  if (scope === undefined) return requested;
  if (requested === undefined) return scope;
  const allowed = new Set(scope);
  return requested.filter(id => allowed.has(String(id)));
}

/** Whether `candidateId` is inside the scope (`undefined` scope = everyone). */
export function inScope(
  scope: string[] | undefined,
  candidateId: unknown
): boolean {
  if (scope === undefined) return true;
  return candidateId != null && scope.includes(String(candidateId));
}

/**
 * Throws a 404 unless the user may see this candidate. A 404 (not 403) so a
 * restricted user cannot tell an existing candidate from a missing one.
 */
export async function assertCandidateVisible(
  user: ScopeUser,
  candidateId: unknown,
  notFound: { code: string; message: string } = {
    code: 'CANDIDATE_NOT_FOUND',
    message: 'Candidate not found',
  }
): Promise<void> {
  const scope = await assignedCandidateIds(user);
  if (!inScope(scope, candidateId)) {
    throw new AppError(404, notFound.code, notFound.message);
  }
}
