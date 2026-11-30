import User from '../../features/users/user.model';

/**
 * Ending sessions right away.
 *
 * Access tokens are signed JWTs that live for JWT_ACCESS_EXPIRES (hours), so
 * on their own they keep working after logout, deactivation or a role change.
 * Every user has a `tokenVersion` number, copied into each access token as
 * `tv`. Each request compares the two: when they differ, the token was issued
 * before the user's sessions were ended and is refused with a 401.
 *
 * Bumping the number ends every access token at once. Whether the user can get
 * a new one depends on the refresh cookie:
 * - logout, deactivation, password change: the stored refresh tokens are
 *   cleared too, so the session is over and the user must sign in again;
 * - role or permission change: the refresh tokens are kept, so the frontend's
 *   automatic refresh-on-401 quietly fetches a token with the new rights.
 *
 * Users and tokens from before this change have no number: both count as 0, so
 * nobody is signed out by the deploy itself.
 */

export interface SessionState {
  tokenVersion: number;
  isActive: boolean;
}

/** The live fields a token is checked against; null when the user is gone. */
export const getSessionState = async (
  userId: string
): Promise<SessionState | null> => {
  const user = await User.findById(userId)
    .select('tokenVersion isActive')
    .lean<{ tokenVersion?: number; isActive?: boolean }>();
  if (!user) return null;
  return {
    tokenVersion: user.tokenVersion ?? 0,
    isActive: user.isActive !== false,
  };
};

/**
 * True when an already signature-checked access token still belongs to a live
 * session: the user exists, is active, and the token's version is current.
 */
export const isAccessTokenCurrent = async (
  decoded: Record<string, unknown>
): Promise<boolean> => {
  if (typeof decoded._id !== 'string' || !/^[a-f0-9]{24}$/i.test(decoded._id)) {
    return false;
  }
  const state = await getSessionState(decoded._id);
  if (!state || !state.isActive) return false;
  const tv = typeof decoded.tv === 'number' ? decoded.tv : 0;
  return tv === state.tokenVersion;
};

/**
 * Update fragment that ends every access token of the matched users. Use it in
 * `updateOne` / `updateMany`; documents loaded with `findById` use
 * `bumpTokenVersion` instead.
 */
export const BUMP_TOKEN_VERSION = { $inc: { tokenVersion: 1 } } as const;

/**
 * Mark a loaded user document so its next `save()` ends its access tokens.
 *
 * Uses `$inc`, not "loaded value + 1": two bumps racing each other (an admin's
 * role change and the user's own logout + login) must both count. With a
 * plain `$set` the admin's save could write the same number the new login's
 * token already carries, and that token would keep the old role.
 */
export const bumpTokenVersion = (user: {
  $inc(path: string, value: number): unknown;
}): void => {
  user.$inc('tokenVersion', 1);
};

