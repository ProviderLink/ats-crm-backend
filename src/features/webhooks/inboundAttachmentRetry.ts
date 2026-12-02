/**
 * How long after an inbound email arrives we keep asking Resend to retry when
 * its attachment list fails. Resend retries a failed webhook at about 5 s,
 * 5 min, 30 min, 2 h, 5 h, 10 h and 10 h (about 27 hours in all). Within this
 * window a failed list fails the webhook so the retry fetches the attachments
 * again; after it, the reply is stored without them rather than lost entirely
 * on Resend's last attempts.
 */
export const ATTACHMENT_RETRY_WINDOW_MS = 12 * 60 * 60 * 1000;

/**
 * Whether a failed attachment list should fail the webhook (so Resend retries)
 * instead of storing the reply without its attachments. True while the event
 * is younger than `ATTACHMENT_RETRY_WINDOW_MS`. An event time that is missing,
 * unreadable or more than an hour in the future gives false, which keeps the
 * older behaviour so the reply itself is never put at risk.
 */
export function shouldRetryAttachments(
  eventCreatedAt: string | undefined,
  now: number = Date.now()
): boolean {
  if (typeof eventCreatedAt !== 'string' || !eventCreatedAt) return false;
  const created = Date.parse(eventCreatedAt);
  if (Number.isNaN(created)) return false;
  const age = now - created;
  if (age < -60 * 60 * 1000) return false;
  return age < ATTACHMENT_RETRY_WINDOW_MS;
}
