import bcrypt from 'bcryptjs';
import crypto from 'crypto';
import jwt from 'jsonwebtoken';
import { env } from '../../config/env';
import AppError from '../../shared/utils/AppError';
import { sendEmail } from '../../shared/utils/email';
import { disconnectUser } from '../../sockets/presence';
import { bumpTokenVersion } from '../../shared/utils/sessionRevocation';
import { createLog } from '../activity-logs/activityLog.service';
import User from '../users/user.model';
import type { AuthTokenPayload, LoginInput } from './auth.types';

/** Record a sign-in attempt against the account it was for. */
const logSignIn = (
  action: 'login' | 'login_failed',
  userId: string,
  app: 'ats' | 'crm',
  ip?: string,
  reason?: string
): void => {
  createLog({
    action,
    resourceType: 'user',
    resourceId: userId,
    metadata: { app, ...(ip ? { ip } : {}), ...(reason ? { reason } : {}) },
    performedBy: action === 'login' ? userId : null,
  });
};

export const login = async (input: LoginInput, ip?: string) => {
  const app = input.app ?? 'ats';
  const user = await User.findOne({ email: input.email.toLowerCase() });
  // An unknown email is not logged: there is no account to attach it to and
  // anyone could fill the log with made-up addresses.
  if (!user) {
    throw new AppError(
      401,
      'AUTH_INVALID_CREDENTIALS',
      'Invalid email or password'
    );
  }

  // Check the password first, so a stranger cannot learn that an account
  // exists and is deactivated.
  const match = await bcrypt.compare(input.password, user.passwordHash);
  if (!match) {
    logSignIn('login_failed', String(user._id), app, ip, 'wrong_password');
    throw new AppError(
      401,
      'AUTH_INVALID_CREDENTIALS',
      'Invalid email or password'
    );
  }

  if (!user.isActive) {
    logSignIn('login_failed', String(user._id), app, ip, 'inactive');
    throw new AppError(401, 'USER_INACTIVE', 'Account is deactivated');
  }

  const payload: AuthTokenPayload = {
    _id: String(user._id),
    firstName: user.firstName,
    lastName: user.lastName,
    roles: user.roles,
    appAccess: user.appAccess,
    permissions: user.permissions as unknown as Record<
      string,
      Record<string, boolean>
    >,
    candidateRef: user.candidateRef ? String(user.candidateRef) : null,
    clientRef: user.clientRef ? String(user.clientRef) : null,
    tv: user.tokenVersion ?? 0,
  };

  const accessToken = jwt.sign(payload, env.JWT_ACCESS_SECRET, {
    expiresIn:
      env.JWT_ACCESS_EXPIRES as unknown as jwt.SignOptions['expiresIn'],
  });
  const refreshToken = jwt.sign(
    { _id: String(user._id) },
    env.JWT_REFRESH_SECRET,
    {
      expiresIn:
        env.JWT_REFRESH_EXPIRES as unknown as jwt.SignOptions['expiresIn'],
    }
  );

  // Store refresh token and last login in the app-specific fields
  if (app === 'crm') {
    user.refreshTokenCrm = refreshToken;
    user.lastLoginCrm = new Date();
  } else {
    user.refreshTokenAts = refreshToken;
    user.lastLoginAts = new Date();
  }
  await user.save();

  logSignIn('login', String(user._id), app, ip);

  return { user: user.toSafeObject(), accessToken, refreshToken, app };
};

export const logout = async (userId: string, app?: 'ats' | 'crm') => {
  const user = await User.findById(userId);
  if (user) {
    if (app === 'crm') {
      user.refreshTokenCrm = null;
    } else if (app === 'ats') {
      user.refreshTokenAts = null;
    } else {
      // No app specified — clear both
      user.refreshTokenAts = null;
      user.refreshTokenCrm = null;
    }
    // End the access token right away instead of when it expires. This ends
    // the access tokens of both apps; the app still signed in keeps its
    // refresh cookie and quietly gets a new one on its next request.
    bumpTokenVersion(user);
    await user.save();
    // Close the signed-out app's sockets now; the presence dot clears at once.
    disconnectUser(
      String(user._id),
      app === 'crm' ? ['crm'] : app === 'ats' ? ['ats'] : ['ats', 'crm']
    );
  }
};

/** A session counts as active again only if the stored time is older than this. */
const LAST_ACTIVE_THROTTLE_MS = 5 * 60 * 1000;

export const refreshToken = async (
  token: string,
  app: 'ats' | 'crm' = 'ats'
) => {
  let decoded: jwt.JwtPayload;
  try {
    decoded = jwt.verify(token, env.JWT_REFRESH_SECRET) as jwt.JwtPayload;
  } catch {
    throw new AppError(401, 'AUTH_TOKEN_INVALID', 'Invalid refresh token');
  }

  const user = await User.findById(decoded._id);
  if (!user) {
    throw new AppError(401, 'AUTH_TOKEN_INVALID', 'Invalid refresh token');
  }
  // A deactivated user must not keep minting access tokens on a refresh
  // cookie issued before they were deactivated.
  if (!user.isActive) {
    throw new AppError(401, 'USER_INACTIVE', 'Account is deactivated');
  }

  // Check the correct app-specific refresh token
  const storedToken =
    app === 'crm' ? user.refreshTokenCrm : user.refreshTokenAts;
  if (storedToken !== token) {
    throw new AppError(401, 'AUTH_TOKEN_INVALID', 'Invalid refresh token');
  }

  const payload: AuthTokenPayload = {
    _id: String(user._id),
    firstName: user.firstName,
    lastName: user.lastName,
    roles: user.roles,
    appAccess: user.appAccess,
    permissions: user.permissions as unknown as Record<
      string,
      Record<string, boolean>
    >,
    candidateRef: user.candidateRef ? String(user.candidateRef) : null,
    clientRef: user.clientRef ? String(user.clientRef) : null,
    tv: user.tokenVersion ?? 0,
  };

  const accessToken = jwt.sign(payload, env.JWT_ACCESS_SECRET, {
    expiresIn:
      env.JWT_ACCESS_EXPIRES as unknown as jwt.SignOptions['expiresIn'],
  });

  // Staying signed in via the refresh cookie is still activity: without this
  // "last sign-in" only moved on a password login and looked days old.
  // `timestamps: false` keeps `updatedAt` meaning "profile changed", and a
  // failure here must never block the refresh itself.
  const field = app === 'crm' ? 'lastLoginCrm' : 'lastLoginAts';
  const last = user[field];
  if (!last || Date.now() - last.getTime() > LAST_ACTIVE_THROTTLE_MS) {
    const now = new Date();
    try {
      await User.updateOne(
        { _id: user._id },
        { $set: { [field]: now } },
        { timestamps: false }
      );
      user[field] = now;
    } catch {
      // Best effort only.
    }
  }

  return { user: user.toSafeObject(), accessToken };
};

export const forgotPassword = async (email: string) => {
  const user = await User.findOne({ email: email.toLowerCase() });
  if (!user || !user.isActive) return;

  const resetToken = crypto.randomBytes(32).toString('hex');
  user.passwordResetToken = resetToken;
  user.passwordResetExpires = new Date(Date.now() + 60 * 60 * 1000);
  await user.save();

  // CRM-only accounts (VAs, clients, account managers) reset in the CRM.
  const crmOnly =
    user.appAccess.includes('crm') && !user.appAccess.includes('ats');
  const productName = crmOnly ? 'Arista CRM' : 'Arista ATS';
  const resetUrl = crmOnly
    ? `${env.CRM_FRONTEND_URL}/reset-password?token=${resetToken}`
    : `${env.ATS_FRONTEND_URL}/ats/reset-password?token=${resetToken}`;
  await sendEmail({
    to: [user.email],
    subject: `Reset your ${productName} password`,
    html: `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
</head>
<body style="margin:0;padding:0;background-color:#f4f4f7;font-family:Arial,Helvetica,sans-serif;">
  <table width="100%" cellpadding="0" cellspacing="0" style="background-color:#f4f4f7;padding:40px 0;">
    <tr>
      <td align="center">
        <table width="600" cellpadding="0" cellspacing="0" style="background-color:#ffffff;border-radius:8px;overflow:hidden;box-shadow:0 2px 8px rgba(0,0,0,0.08);">
          <!-- Header -->
          <tr>
            <td style="background-color:#1a1a2e;padding:32px 40px;text-align:center;">
              <h1 style="color:#ffffff;font-size:24px;margin:0;font-weight:700;">${productName}</h1>
            </td>
          </tr>
          <!-- Body -->
          <tr>
            <td style="padding:40px;">
              <h2 style="color:#1a1a2e;font-size:20px;margin:0 0 16px;">Password Reset Request</h2>
              <p style="color:#4a4a5a;font-size:15px;line-height:1.6;margin:0 0 24px;">
                You recently requested to reset your password for your ${productName} account.
                Click the button below to set a new password:
              </p>
              <table cellpadding="0" cellspacing="0" style="margin:0 0 32px;">
                <tr>
                  <td align="center" style="background-color:#4361ee;border-radius:6px;padding:14px 36px;">
                    <a href="${resetUrl}" style="color:#ffffff;font-size:15px;font-weight:600;text-decoration:none;display:inline-block;">Reset Your Password</a>
                  </td>
                </tr>
              </table>
              <p style="color:#4a4a5a;font-size:14px;line-height:1.5;margin:0 0 8px;">
                Or copy and paste this link into your browser:
              </p>
              <p style="color:#4361ee;font-size:13px;line-height:1.5;margin:0 0 24px;word-break:break-all;">
                ${resetUrl}
              </p>
              <div style="border-top:1px solid #e8e8ec;padding-top:20px;">
                <p style="color:#8a8a9a;font-size:13px;line-height:1.5;margin:0 0 8px;">
                  ⏱ This link expires in <strong>1 hour</strong>.
                </p>
                <p style="color:#8a8a9a;font-size:13px;line-height:1.5;margin:0;">
                  If you did not request this, you can safely ignore this email.
                </p>
              </div>
            </td>
          </tr>
          <!-- Footer -->
          <tr>
            <td style="background-color:#fafafa;padding:24px 40px;text-align:center;">
              <p style="color:#8a8a9a;font-size:12px;margin:0;">
                &copy; ${new Date().getFullYear()} ${productName}. All rights reserved.
              </p>
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`,
  });
};

export const resetPassword = async (token: string, password: string) => {
  // Accept both passwordResetToken (forgot password flow) and inviteToken (invitation flow)
  const user = await User.findOne({
    $or: [
      {
        passwordResetToken: token,
        passwordResetExpires: { $gt: new Date() },
      },
      {
        inviteToken: token,
        inviteTokenExpires: { $gt: new Date() },
      },
    ],
  });
  if (!user) {
    throw new AppError(
      400,
      'AUTH_TOKEN_INVALID',
      'Reset link is invalid or has expired'
    );
  }

  // Only an invitation (issued by an admin) may activate an account. A plain
  // password-reset token must never bring a deactivated user back.
  const viaInvite = user.inviteToken === token;

  user.passwordHash = await bcrypt.hash(password, 12);
  user.passwordResetToken = null;
  user.passwordResetExpires = null;
  user.inviteToken = null;
  user.inviteTokenExpires = null;
  user.emailVerified = true;
  user.isInviteAccepted = true;
  if (viaInvite) user.isActive = true;
  user.refreshTokenAts = null;
  user.refreshTokenCrm = null;
  bumpTokenVersion(user);
  await user.save();
  disconnectUser(String(user._id));

  createLog({
    action: viaInvite ? 'invite_accepted' : 'password_reset',
    resourceType: 'user',
    resourceId: String(user._id),
    performedBy: String(user._id),
  });
};

export const changePassword = async (
  userId: string,
  currentPassword: string,
  newPassword: string
): Promise<void> => {
  const user = await User.findById(userId);
  if (!user) {
    throw new AppError(404, 'USER_NOT_FOUND', 'User not found');
  }

  const isMatch = await bcrypt.compare(currentPassword, user.passwordHash);
  if (!isMatch) {
    throw new AppError(
      400,
      'AUTH_INVALID_CREDENTIALS',
      'Current password is incorrect'
    );
  }

  user.passwordHash = await bcrypt.hash(newPassword, 12);
  user.refreshTokenAts = null;
  user.refreshTokenCrm = null;
  bumpTokenVersion(user);
  await user.save();
  disconnectUser(String(user._id));

  createLog({
    action: 'password_changed',
    resourceType: 'user',
    resourceId: String(user._id),
    performedBy: String(user._id),
  });
};

export const verifyEmail = async (token: string) => {
  const user = await User.findOne({
    inviteToken: token,
    inviteTokenExpires: { $gt: new Date() },
  });
  if (!user) {
    throw new AppError(
      400,
      'AUTH_TOKEN_INVALID',
      'Verification link is invalid or has expired'
    );
  }

  // Mark email as verified and invitation as accepted, but do NOT consume
  // the inviteToken — it's still needed for the subsequent set-password call.
  user.emailVerified = true;
  user.isInviteAccepted = true;
  await user.save();
};

export const setPassword = async (token: string, password: string) => {
  const user = await User.findOne({
    inviteToken: token,
    inviteTokenExpires: { $gt: new Date() },
  });
  if (!user) {
    throw new AppError(
      400,
      'AUTH_TOKEN_INVALID',
      'Invite link is invalid or has expired'
    );
  }

  user.passwordHash = await bcrypt.hash(password, 12);
  user.emailVerified = true;
  user.isInviteAccepted = true;
  user.isActive = true;
  user.inviteToken = null;
  user.inviteTokenExpires = null;
  await user.save();

  createLog({
    action: 'invite_accepted',
    resourceType: 'user',
    resourceId: String(user._id),
    performedBy: String(user._id),
  });
};
