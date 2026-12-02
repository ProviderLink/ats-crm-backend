/**
 * How long a webhook event id is remembered. Resend (via Svix) retries a failed
 * delivery for about a day with the same id, and a signed request is only
 * accepted for 5 minutes, so a week covers both with room to spare.
 */
export const EVENT_ID_TTL_SECONDS = 7 * 24 * 60 * 60;

/**
 * An event still marked "processing" after this long was being handled when
 * the server stopped (restart, deploy, crash). The next retry takes it over.
 * Resend retries after 5 seconds, then 5 minutes, 30 minutes and so on, so the
 * 5-minute retry is the one that picks it up.
 */
export const STUCK_AFTER_MS = 2 * 60 * 1000;

/**
 * - `claimed`: this request handles the event.
 * - `done`: the event was already handled; ignore the repeat.
 * - `in-progress`: another request is handling it right now.
 */
export type ClaimResult = 'claimed' | 'done' | 'in-progress';

/** Where event ids are recorded. Swappable so tests need no database. */
export interface EventIdStore {
  claim(eventId: string, type: string, now: Date): Promise<ClaimResult>;
  /** Mark the event handled, so every later copy is ignored. */
  markDone(eventId: string): Promise<void>;
  /** Forget the id, so a later retry of the same event is handled. */
  release(eventId: string): Promise<void>;
}

/**
 * Run `handle` once per event id. A replay of a signed event (or Resend
 * retrying one we already handled) returns 'duplicate', so it cannot add a
 * second open or click. A copy that arrives while the first is still being
 * handled returns 'in-progress': answer it with an error so Resend retries
 * later instead of treating it as delivered. If `handle` fails, or the server
 * stops part way, the event is not marked done, so Resend's retry handles it.
 */
export async function handleEventOnce(
  eventId: string,
  type: string,
  handle: () => Promise<void>,
  store: EventIdStore,
  now: Date = new Date()
): Promise<'processed' | 'duplicate' | 'in-progress'> {
  const claim = await store.claim(eventId, type, now);
  if (claim === 'done') return 'duplicate';
  if (claim === 'in-progress') return 'in-progress';
  try {
    await handle();
  } catch (err) {
    await store.release(eventId).catch(() => undefined);
    throw err;
  }
  // The event was handled. If only this bookkeeping fails, still answer OK so
  // Resend does not send it again (the store logs the failure).
  await store.markDone(eventId).catch(() => undefined);
  return 'processed';
}
