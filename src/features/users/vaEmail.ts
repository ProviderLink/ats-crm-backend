/**
 * Email rules for a hired VA. Pure functions (no database), so they can be
 * unit tested; the database checks live in vaEmail.service.ts.
 *
 * A VA can have two addresses:
 *   - personal email: `candidate.email`, from their application. Never
 *     overwritten; it is how the ATS knows the candidate.
 *   - work email: `candidate.workEmail`, optional, set once hired.
 * Their CRM login (`user.email`) is one of the two, picked by an admin when
 * giving CRM access.
 */

export function normalizeEmail(email: string | null | undefined): string {
  return (email ?? '').trim().toLowerCase();
}

export interface VaCandidateEmails {
  email: string;
  workEmail?: string | null;
}

export interface VaLoginAccount {
  email: string;
  isActive: boolean;
  appAccess: readonly string[];
}

/**
 * The address to reach a VA at. Once a working CRM account exists its login
 * email wins, because that is the address the VA uses for Arista. Before
 * that, the work email when set, else the personal email.
 */
export function pickVaActiveEmail(
  candidate: VaCandidateEmails,
  login?: VaLoginAccount | null
): string {
  if (login && login.isActive && login.appAccess.includes('crm')) {
    const loginEmail = normalizeEmail(login.email);
    if (loginEmail) return loginEmail;
  }
  return normalizeEmail(candidate.workEmail) || normalizeEmail(candidate.email);
}

/**
 * Which of the candidate's own addresses a CRM invite may go to. Only these
 * two are accepted, so the endpoint cannot be used to invite an arbitrary
 * address. Returns the normalized address, or null when it is neither.
 */
export function resolveProvisionEmail(
  candidate: VaCandidateEmails,
  requested: string | null | undefined
): string | null {
  const personal = normalizeEmail(candidate.email);
  const work = normalizeEmail(candidate.workEmail);
  const wanted = normalizeEmail(requested);
  // No choice sent: same default the dialog shows (work, else personal).
  if (!wanted) return work || personal || null;
  if (wanted === personal || (work && wanted === work)) return wanted;
  return null;
}
