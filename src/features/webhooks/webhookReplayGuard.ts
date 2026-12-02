import { randomUUID } from 'node:crypto';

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
 * 5-minute retry is the one that picks it up. Real handlers finish in well
 * under a second, so 4 minutes leaves a slow one plenty of time before another
 * copy may take over, while staying below the 5-minute retry.
 */
export const STUCK_AFTER_MS = 4 * 60 * 1000;

/** Waits before each extra attempt to mark an event done. */
export const MARK_DONE_RETRY_DELAYS_MS = [100, 500];

/**
 * - `claimed`: this request handles the event.
 * - `done`: the event was already handled; ignore the repeat.
 * - `in-progress`: another request is handling it right now.
 */
export type ClaimResult = 'claimed' | 'done' | 'in-progress';

/**
 * Where event ids are recorded. Swappable so tests need no database.
 *
 * Every claim (first claim or takeover of a stuck one) stores a fresh random
 * `token`. `markDone` and `release` only touch the row while it still holds
 * that token, so a slow request that was taken over cannot finish or delete
 * the row that now belongs to the request that took it over.
 */
export interface EventIdStore {
  claim(
    eventId: string,
    type: string,
    now: Date,
    token: string
  ): Promise<ClaimResult>;
  /**
   * Mark the event handled, so every later copy is ignored. Resolves false if
   * the row no longer holds `token` (another request took it over). Rejects if
   * the database could not be written.
   */
  markDone(eventId: string, token: string): Promise<boolean>;
  /** Forget the id, so a later retry of the same event is handled. */
  release(eventId: string, token: string): Promise<void>;
}

const wait = (ms: number) => new Promise(r => setTimeout(r, ms));

/**
 * Mark the event done, trying again a couple of times if the database write
 * fails. A row left "processing" could otherwise be taken over by a replay a
 * few minutes later and counted again.
 */
async function markDoneWithRetry(
  store: EventIdStore,
  eventId: string,
  token: string,
  delaysMs: number[]
): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      await store.markDone(eventId, token);
      return;
    } catch {
      if (attempt >= delaysMs.length) return; // the store logged each failure
      await wait(delaysMs[attempt]);
    }
  }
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
  now: Date = new Date(),
  markDoneRetryDelaysMs: number[] = MARK_DONE_RETRY_DELAYS_MS
): Promise<'processed' | 'duplicate' | 'in-progress'> {
  const token = randomUUID();
  const claim = await store.claim(eventId, type, now, token);
  if (claim === 'done') return 'duplicate';
  if (claim === 'in-progress') return 'in-progress';
  try {
    await handle();
  } catch (err) {
    await store.release(eventId, token).catch(() => undefined);
    throw err;
  }
  // The event was handled. If only this bookkeeping fails, still answer OK so
  // Resend does not send it again.
  await markDoneWithRetry(store, eventId, token, markDoneRetryDelaysMs);
  return 'processed';
}
