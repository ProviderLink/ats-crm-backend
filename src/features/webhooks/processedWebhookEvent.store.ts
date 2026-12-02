import { Schema, model } from 'mongoose';
import logger from '../../shared/utils/logger';
import {
  ClaimResult,
  EVENT_ID_TTL_SECONDS,
  EventIdStore,
  STUCK_AFTER_MS,
} from './webhookReplayGuard';

/**
 * One row per webhook event, keyed by its `svix-id`. `status` is "processing"
 * while it is being handled and "done" once it succeeded. `claimToken` is a
 * random value naming the request that currently handles it. MongoDB deletes
 * each row by itself once it is EVENT_ID_TTL_SECONDS old.
 */
const processedWebhookEventSchema = new Schema(
  {
    _id: { type: String, required: true },
    type: { type: String },
    status: { type: String, enum: ['processing', 'done'] },
    claimedAt: { type: Date },
    claimToken: { type: String },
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

export const mongoEventIdStore: EventIdStore = {
  async claim(eventId, type, now, token): Promise<ClaimResult> {
    try {
      await ProcessedWebhookEvent.create({
        _id: eventId,
        type,
        status: 'processing',
        claimedAt: now,
        claimToken: token,
      });
      return 'claimed';
    } catch (err: any) {
      if (err?.code !== 11000) throw err;
    }
    // Already recorded. Take it over only if it is stuck in "processing".
    const takenOver = await ProcessedWebhookEvent.findOneAndUpdate(
      {
        _id: eventId,
        status: 'processing',
        claimedAt: { $lt: new Date(now.getTime() - STUCK_AFTER_MS) },
      },
      { $set: { claimedAt: now, claimToken: token } }
    );
    if (takenOver) return 'claimed';
    const row = await ProcessedWebhookEvent.findById(eventId).lean();
    if (!row) return 'in-progress'; // released just now; Resend will retry
    return row.status === 'processing' ? 'in-progress' : 'done';
  },
  async markDone(eventId, token) {
    try {
      const res = await ProcessedWebhookEvent.updateOne(
        { _id: eventId, status: 'processing', claimToken: token },
        { $set: { status: 'done' } }
      );
      if (res.matchedCount === 0) {
        // Another request took the event over while this one was running.
        // That request finishes the row.
        logger.warn(`Webhook event ${eventId} was taken over before done`);
        return false;
      }
      return true;
    } catch (err) {
      // The caller tries again. If every try fails the row stays
      // "processing": later copies are told to retry until it counts as stuck.
      logger.error(`Could not mark webhook event ${eventId} done`, {
        error: (err as Error).message,
      });
      throw err;
    }
  },
  async release(eventId, token) {
    // Only the request that holds the row may delete it, never one that was
    // taken over.
    await ProcessedWebhookEvent.deleteOne({
      _id: eventId,
      status: 'processing',
      claimToken: token,
    });
  },
};
