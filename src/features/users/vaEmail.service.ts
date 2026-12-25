import crypto from 'crypto';
import mongoose from 'mongoose';
import { env } from '../../config/env';
import { AppError } from '../../shared/utils/AppError';
import { sendEmail } from '../../shared/utils/email';
import logger from '../../shared/utils/logger';
import { bumpTokenVersion } from '../../shared/utils/sessionRevocation';
import { emitToAts, safeEmitToAts } from '../../sockets';
import { disconnectUser } from '../../sockets/presence';
import { createLog } from '../activity-logs/activityLog.service';
import Candidate, {
  type ICandidateDocument,
} from '../candidates/candidate.model';
import type { ICandidate } from '../candidates/candidate.types';
import User from './user.model';
import type { SafeUser } from './user.types';
import { sendTeamMemberInvite } from './user.service';
import { normalizeEmail, pickVaActiveEmail } from './vaEmail';

const INVITE_TTL_MS = 24 * 60 * 60 * 1000;

/**
 * Refuses an address that belongs to someone else: another candidate (as
 * their personal or work email) or an account not linked to this candidate.
 * `ignoreUserId` skips the VA's own account when their login is being moved.
 */
export async function assertEmailFreeForVa(
  email: string,
  candidateId: string,
  opts: { ignoreUserId?: string } = {}
): Promise<void> {
  const other = await Candidate.findOne({
    _id: { $ne: new mongoose.Types.ObjectId(candidateId) },
    $or: [{ email }, { workEmail: email }],
  }).select('_id');
  if (other) {
    throw new AppError(
      409,
      'EMAIL_IN_USE',
      'This email belongs to another candidate'
    );
  }

  const user = await User.findOne({ email }).select('_id candidateRef');
  if (
    user &&
    String(user._id) !== opts.ignoreUserId &&
    String(user.candidateRef ?? '') !== candidateId
  ) {
    throw new AppError(
      409,
      'EMAIL_IN_USE',
      'This email is already used by another Arista account'
    );
  }
}

/** The VA's CRM account, if one was ever created for this candidate. */
export function findVaLogin(candidateId: string) {
  return User.findOne({
    candidateRef: new mongoose.Types.ObjectId(candidateId),
  });
}

/** Whether the VA has accepted their invite and can sign in to the CRM now. */
export async function vaCanSignIn(candidateId: string): Promise<boolean> {
  const login = await findVaLogin(candidateId).select(
    'isActive emailVerified appAccess'
  );
  return (
    !!login &&
    login.isActive &&
    login.emailVerified &&
    (login.appAccess as string[]).includes('crm')
  );
}

/** Where to email a VA now (see `pickVaActiveEmail`). */
export async function getVaActiveEmail(
  candidate: Pick<ICandidateDocument, '_id' | 'email' | 'workEmail'>
): Promise<string> {
  const login = await findVaLogin(String(candidate._id)).select(
    'email isActive appAccess'
  );
  return pickVaActiveEmail(
    { email: candidate.email, workEmail: candidate.workEmail },
    login
      ? {
          email: login.email,
          isActive: login.isActive,
          appAccess: login.appAccess as string[],
        }
      : null
  );
}

/**
 * Sets or clears a hired VA's work email. Does not touch their CRM login:
 * moving the login is its own, explicit action (`changeVaLoginEmail`).
 */
export async function setCandidateWorkEmail(
  candidateId: string,
  workEmail: string | null,
  updatedBy: string
): Promise<ICandidate> {
  const candidate = await Candidate.findById(candidateId);
  if (!candidate) {
    throw new AppError(404, 'CANDIDATE_NOT_FOUND', 'Candidate not found');
  }
  if (candidate.status !== 'hired') {
    throw new AppError(
      400,
      'VALIDATION_ERROR',
      'A work email can only be set for a hired VA'
    );
  }

  const next = normalizeEmail(workEmail) || null;
  const current = normalizeEmail(candidate.workEmail) || null;
  if (next === current) return candidate.toSafeObject();

  if (next && next === normalizeEmail(candidate.email)) {
    throw new AppError(
      400,
      'VALIDATION_ERROR',
      'This is already the personal email; enter a different work email'
    );
  }

  // The current work email may be the VA's CRM login. Changing it here would
  // leave the login on an address the ATS no longer knows about.
  const login = await findVaLogin(candidateId).select('email');
  if (current && login && normalizeEmail(login.email) === current) {
    throw new AppError(
      409,
      'WORK_EMAIL_IS_LOGIN',
      'This work email is the VA\'s CRM login. Use "Change CRM login email" instead.'
    );
  }

  if (next) await assertEmailFreeForVa(next, candidateId);

  candidate.workEmail = next;
  await candidate.save();

  createLog({
    action: 'updated',
    resourceType: 'candidate',
    resourceId: candidateId,
    metadata: {
      changes: [
        next
          ? current
            ? `Work email changed from "${current}" to "${next}"`
            : `Work email set to "${next}"`
          : `Work email "${current}" removed`,
      ],
    },
    performedBy: updatedBy,
  });

  const result = candidate.toSafeObject();
  emitToAts('candidates', 'candidate:updated', result);
  return result;
}

/**
 * Moves a VA's CRM login to another address. The login always stays one of
 * the candidate's own addresses, so a new address is also saved as their
 * work email.
 *
 * - Invite never accepted: the old invite link stops working and a new one
 *   goes to the new address.
 * - Already signed up: the password is kept, every session ends (the VA signs
 *   in again with the new email), and both addresses are told about it.
 */
export async function changeVaLoginEmail(
  userId: string,
  newEmailRaw: string,
  changedBy: { id: string; name: string }
): Promise<SafeUser> {
  const user = await User.findById(userId);
  if (!user) throw new AppError(404, 'USER_NOT_FOUND', 'User not found');
  if (!(user.roles as string[]).includes('va') || !user.candidateRef) {
    throw new AppError(
      400,
      'VALIDATION_ERROR',
      'Only a VA account linked to a candidate can be changed here'
    );
  }

  const newEmail = normalizeEmail(newEmailRaw);
  const oldEmail = normalizeEmail(user.email);
  if (!newEmail) {
    throw new AppError(400, 'VALIDATION_ERROR', 'Enter an email address');
  }
  if (newEmail === oldEmail) {
    throw new AppError(
      400,
      'VALIDATION_ERROR',
      'This is already the CRM login email'
    );
  }

  const candidateId = String(user.candidateRef);
  const candidate = await Candidate.findById(candidateId);
  if (!candidate) {
    throw new AppError(404, 'CANDIDATE_NOT_FOUND', 'Candidate not found');
  }

  await assertEmailFreeForVa(newEmail, candidateId, { ignoreUserId: userId });

  // Keep the login one of the candidate's own addresses.
  const previousWorkEmail = candidate.workEmail ?? null;
  const setsWorkEmail =
    newEmail !== normalizeEmail(candidate.email) &&
    newEmail !== normalizeEmail(candidate.workEmail);
  if (setsWorkEmail) {
    candidate.workEmail = newEmail;
    await candidate.save();
  }

  const invitePending = !user.emailVerified;
  let inviteToken: string | null = null;
  user.email = newEmail;
  if (invitePending) {
    inviteToken = crypto.randomBytes(32).toString('hex');
    user.inviteToken = inviteToken;
    user.inviteTokenExpires = new Date(Date.now() + INVITE_TTL_MS);
  } else {
    user.refreshTokenAts = null;
    user.refreshTokenCrm = null;
    bumpTokenVersion(user);
  }

  try {
    await user.save();
  } catch (err) {
    // Undo the work email so the candidate is not left half-changed.
    if (setsWorkEmail) {
      candidate.workEmail = previousWorkEmail;
      await candidate.save().catch(() => {});
    }
    if ((err as { code?: number }).code === 11000) {
      throw new AppError(
        409,
        'EMAIL_IN_USE',
        'This email is already used by another Arista account'
      );
    }
    throw err;
  }

  if (!invitePending) disconnectUser(userId);

  const change = `CRM login email changed from "${oldEmail}" to "${newEmail}"`;
  createLog({
    action: 'updated',
    resourceType: 'user',
    resourceId: userId,
    metadata: { changes: [change] },
    performedBy: changedBy.id,
  });
  createLog({
    action: 'updated',
    resourceType: 'candidate',
    resourceId: candidateId,
    metadata: {
      changes: setsWorkEmail
        ? [change, `Work email set to "${newEmail}"`]
        : [change],
    },
    performedBy: changedBy.id,
  });

  if (inviteToken) {
    sendTeamMemberInvite({
      email: newEmail,
      firstName: user.firstName,
      inviteToken,
      invitedByName: changedBy.name,
      inviteUrl: `${env.CRM_FRONTEND_URL}/accept-invitation?token=${inviteToken}`,
    }).catch(err => logger.error('Failed to send VA invite email', err));
  } else {
    notifyLoginEmailChanged(user.firstName, oldEmail, newEmail);
  }

  const safe = user.toSafeObject();
  safeEmitToAts('team', 'user:updated', safe);
  if (setsWorkEmail) {
    emitToAts('candidates', 'candidate:updated', candidate.toSafeObject());
  }
  return safe;
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/** Tells both addresses; the old one so a VA notices an unexpected change. */
function notifyLoginEmailChanged(
  firstName: string,
  oldEmail: string,
  newEmail: string
): void {
  const company = env.COMPANY_NAME;
  const loginUrl = `${env.CRM_FRONTEND_URL}/login`;
  const text = `Hi ${firstName},\n\nYour ${company} CRM sign-in email has been changed from ${oldEmail} to ${newEmail}.\n\nFrom now on, sign in at ${loginUrl} with ${newEmail} and your current password.\n\nIf you did not expect this change, please contact your account manager.`;
  const html = `<p>Hi ${escapeHtml(firstName)},</p>
<p>Your ${escapeHtml(company)} CRM sign-in email has been changed from <strong>${escapeHtml(oldEmail)}</strong> to <strong>${escapeHtml(newEmail)}</strong>.</p>
<p>From now on, <a href="${escapeHtml(loginUrl)}">sign in</a> with <strong>${escapeHtml(newEmail)}</strong> and your current password.</p>
<p>If you did not expect this change, please contact your account manager.</p>`;
  for (const to of [newEmail, oldEmail]) {
    sendEmail({
      to: [to],
      subject: `Your ${company} CRM sign-in email has changed`,
      html,
      text,
    }).catch(err =>
      logger.error('Failed to send login email change notice', { err, to })
    );
  }
}

/**
 * Copies a VA's name, just edited in the ATS, to their CRM login, so they see
 * it themselves and in emails about their account. Running it again changes
 * nothing.
 */
export async function syncVaLoginName(
  candidate: Pick<ICandidateDocument, '_id' | 'firstName' | 'lastName'>,
  updatedBy: string | null
): Promise<void> {
  const login = await findVaLogin(String(candidate._id));
  if (!login) return;

  const before = `${login.firstName} ${login.lastName}`.trim();
  const after = `${candidate.firstName} ${candidate.lastName}`.trim();
  if (before === after) return;
  login.firstName = candidate.firstName;
  login.lastName = candidate.lastName;
  await login.save();

  createLog({
    action: 'updated',
    resourceType: 'user',
    resourceId: String(login._id),
    metadata: { changes: [`Name changed from "${before}" to "${after}"`] },
    performedBy: updatedBy,
  });
  safeEmitToAts('team', 'user:updated', login.toSafeObject());
}
