/** How long an invite link works, for team members, VAs and clients. */
export const INVITE_DAYS = 7;

/** When an invite issued now stops working. */
export const inviteExpiry = (): Date =>
  new Date(Date.now() + INVITE_DAYS * 24 * 60 * 60 * 1000);
