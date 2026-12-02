import { Schema, model } from 'mongoose';

/**
 * How long a webhook event id is remembered. Resend (via Svix) retries a failed
 * delivery for about a day with the same id, and a signed request is only
 * accepted for 5 minutes, so a week covers both with room to spare.
 */
export const EVENT_ID_TTL_SECONDS = 7 * 24 * 60 * 60;

/**
 * One row per webhook event already handled, keyed by its `svix-id`. MongoDB
 * deletes each row by itself once it is EVENT_ID_TTL_SECONDS old.
 */
const processedWebhookEventSchema = new Schema(
  {
    _id: { type: String, required: true },
    type: { type: String },
    receivedAt: {
      type: Date,
      default: Date.now,
      expires: EVENT_ID_TTL_SECONDS,
    },
  },
  { versionKey: false }
);

export const ProcessedWebhookEvent = model(
  'ProcessedWebhookEvent',
  processedWebhookEventSchema,
  'processedwebhookevents'
);

/** Where handled event ids are recorded. Swappable so tests need no database. */
export interface EventIdStore {
  /** Record the id. Returns false if it was already recorded. */
  claim(eventId: string, type: string): Promise<boolean>;
  /** Forget the id, so a later retry of the same event is handled. */
  release(eventId: string): Promise<void>;
}

export const mongoEventIdStore: EventIdStore = {
  async claim(eventId, type) {
    try {
      await ProcessedWebhookEvent.create({ _id: eventId, type });
      return true;
    } catch (err: any) {
      if (err?.code === 11000) return false; // already handled
      throw err;
    }
  },
  async release(eventId) {
    await ProcessedWebhookEvent.deleteOne({ _id: eventId });
  },
};

/**
 * Run `handle` once per event id. A replay of a signed event (or Resend
 * retrying one we already handled) is skipped, so it cannot add a second open
 * or click. If `handle` fails, the id is forgotten again so Resend's retry is
 * not lost.
 */
export async function handleEventOnce(
  eventId: string,
  type: string,
  handle: () => Promise<void>,
  store: EventIdStore = mongoEventIdStore
): Promise<'processed' | 'duplicate'> {
  if (!(await store.claim(eventId, type))) return 'duplicate';
  try {
    await handle();
  } catch (err) {
    await store.release(eventId).catch(() => undefined);
    throw err;
  }
  return 'processed';
}
