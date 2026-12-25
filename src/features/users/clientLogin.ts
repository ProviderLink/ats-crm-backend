/**
 * Who may use an existing account as a client's CRM login. Pure (no database),
 * so it can be unit tested; the lookups live in user.service.ts.
 */

export interface ExistingLogin {
  roles: readonly string[];
  clientRef?: unknown;
}

/**
 * A client is invited on their contact's email. When that email already has an
 * account it may only be reused if it is this client's own login: otherwise a
 * staff account would be turned into a client login, or another client's login
 * would be moved. Returns the message to show, or null when it can be used.
 *
 * `linkedClientExists`: whether the client the account points at is still
 * there. A login left behind by a deleted client can be used again.
 */
export function clientLoginProblem(
  login: ExistingLogin,
  clientId: string,
  linkedClientExists: boolean
): string | null {
  if (!login.roles.includes('client')) {
    return "This contact email already belongs to a staff or VA account. Change the client's primary contact email first.";
  }
  const linkedTo = login.clientRef ? String(login.clientRef) : null;
  if (linkedTo && linkedTo !== clientId && linkedClientExists) {
    return "This contact email is already the CRM login of another client. Change this client's primary contact email first.";
  }
  return null;
}
