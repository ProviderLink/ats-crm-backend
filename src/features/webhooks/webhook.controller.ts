import { Request, Response } from 'express';
import { env } from '../../config/env';
import AppError from '../../shared/utils/AppError';
import catchAsync from '../../shared/utils/catchAsync';
import logger from '../../shared/utils/logger';
import { sendSuccess } from '../../shared/utils/response';
import * as webhookService from './webhook.service';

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

    await webhookService.processWebhookEvent(event);

    sendSuccess(res, { received: true }, 'Webhook processed');
  }
);

