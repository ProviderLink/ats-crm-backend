import { Router } from 'express';
import { handleResendWebhook } from './webhook.controller';

const router: Router = Router();

// POST /api/webhooks/resend - Handle Resend webhook events (no auth — called by Resend)
router.post('/resend', handleResendWebhook);

export default router;
