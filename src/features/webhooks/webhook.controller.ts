import { Request, Response } from 'express';
import { env } from '../../config/env';
import AppError from '../../shared/utils/AppError';
import catchAsync from '../../shared/utils/catchAsync';
import logger from '../../shared/utils/logger';
import { sendSuccess } from '../../shared/utils/response';
import * as webhookService from './webhook.service';
import { mongoEventIdStore } from './processedWebhookEvent.store';
import { handleEventOnce } from './webhookReplayGuard';

if (!env.RESEND_WEBHOOK_SECRET) {
  logger.error(
    'RESEND_WEBHOOK_SECRET is not set: all Resend webhooks will be refused'
  );
}

/**
 * POST /api/webhooks/resend
 * Handle incoming Resend webhook events.
 * This endpoint is called by Resend's servers — no auth middleware.
 */
export const handleResendWebhook = catchAsync(
  async (req: Request, res: Response): Promise<void> => {
    // Fail closed: without the secret no event can be verified, so none is
    // accepted.
    if (!env.RESEND_WEBHOOK_SECRET) {
      logger.error('Resend webhook refused: RESEND_WEBHOOK_SECRET is not set');
      throw new AppError(
        503,
        'WEBHOOK_NOT_CONFIGURED',
        'Webhook signing secret is not configured'
      );
    }
    if (!webhookService.verifyWebhookSignature(req)) {
      logger.warn('Webhook signature verification failed');
      throw new AppError(401, 'INVALID_SIGNATURE', 'Invalid webhook signature');
    }

    const event = req.body;

    if (!event || !event.type) {
      throw new AppError(400, 'INVALID_PAYLOAD', 'Invalid webhook payload');
    }

    // The signature covers svix-id, so a replayed request always carries the
    // same id as the original. Handle each id only once.
    const eventId = req.headers['svix-id'];
    if (typeof eventId !== 'string' || !eventId) {
      throw new AppError(400, 'INVALID_PAYLOAD', 'Missing webhook event id');
    }

    const outcome = await handleEventOnce(
      eventId,
      event.type,
      () => webhookService.processWebhookEvent(event),
      mongoEventIdStore
    );

    if (outcome === 'in-progress') {
      // Another copy is being handled right now. Not a 2xx, so Resend retries
      // later; by then it is done (ignored) or stuck (taken over).
      throw new AppError(
        409,
        'EVENT_IN_PROGRESS',
        'Webhook event is already being processed'
      );
    }

    if (outcome === 'duplicate') {
      logger.info(`Ignoring repeated webhook event ${eventId} (${event.type})`);
      // 200 so Resend stops retrying it.
      sendSuccess(
        res,
        { received: true, duplicate: true },
        'Webhook already processed'
      );
      return;
    }

    sendSuccess(res, { received: true }, 'Webhook processed');
  }
);
