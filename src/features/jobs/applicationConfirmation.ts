/**
 * Sends the "thank you for applying" email at most once per person per job.
 *
 * Someone who submits the careers form twice for the same job (a resubmit,
 * a browser back-and-retry, or a double click) used to get one email per
 * submit. Before sending we now look in the email log for an earlier
 * confirmation for this job to this candidate or this address, and skip if
 * one exists. A failed earlier attempt does not count, so it can be retried.
 * Applying to a different job still sends that job's confirmation.
 *
 * Two submits that arrive at the same moment could both pass the log check
 * before either has written its email, so a key is also held in memory while
 * a send is in progress, and the second submit skips.
 */

export interface ConfirmationTarget {
  candidateId: string;
  email: string;
  jobId: string;
}

export interface ConfirmationDeps {
  /** True when an earlier confirmation for this job reached this person. */
  alreadySent: (target: ConfirmationTarget) => Promise<boolean>;
  /** Sends the email and records it in the email log. */
  send: () => Promise<unknown>;
}

const inFlight = new Set<string>();

const keyFor = (t: ConfirmationTarget) =>
  `${t.jobId}|${t.email.trim().toLowerCase()}`;

/**
 * Returns 'sent' when the email went out, or 'skipped' when this person has
 * already been sent (or is being sent) the confirmation for this job.
 */
export async function sendApplicationConfirmationOnce(
  target: ConfirmationTarget,
  deps: ConfirmationDeps
): Promise<'sent' | 'skipped'> {
  const key = keyFor(target);
  if (inFlight.has(key)) return 'skipped';
  inFlight.add(key);
  try {
    if (await deps.alreadySent(target)) return 'skipped';
    await deps.send();
    return 'sent';
  } finally {
    inFlight.delete(key);
  }
}
