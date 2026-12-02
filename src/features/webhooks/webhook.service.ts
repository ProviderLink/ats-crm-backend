import { Request } from 'express';
import { Resend } from 'resend';
import { Webhook } from 'svix';
import { uploadToCloudinary } from '../../config/cloudinary';
import { env } from '../../config/env';
import logger from '../../shared/utils/logger';
import Candidate from '../candidates/candidate.model';
import Email, { type IEmailDocument } from '../emails/email.model';
import { broadcastEmail } from '../emails/email.realtime';
import ExternalMeeting from '../external-meetings/externalMeeting.model';
import { shouldRetryAttachments } from './inboundAttachmentRetry';
import type { ProcessedAttachment, ResendWebhookEvent } from './webhook.types';

const resend = new Resend(env.RESEND_API_KEY);
const MAX_KEPT_ATTACHMENT_BYTES = 25 * 1024 * 1024;

/**
 * Longest wait for one Resend API call while handling an inbound email. Well
 * under the replay guard's 4-minute takeover, so a hung call can never let a
 * retry take the event over and store the reply a second time.
 */
export const RESEND_FETCH_TIMEOUT_MS = 30 * 1000;

/** Thrown when a Resend API call takes longer than `RESEND_FETCH_TIMEOUT_MS`. */
class ResendTimeoutError extends Error {
  constructor(what: string) {
    super(`Resend API timed out after ${RESEND_FETCH_TIMEOUT_MS} ms: ${what}`);
    this.name = 'ResendTimeoutError';
  }
}

async function withResendTimeout<T>(what: string, call: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new ResendTimeoutError(what)),
      RESEND_FETCH_TIMEOUT_MS
    );
  });
  try {
    return await Promise.race([call, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/** Thrown to make Resend retry an inbound email whose attachments failed. */
export class InboundAttachmentsUnavailableError extends Error {
  constructor(emailId: string, reason: string) {
    super(
      `Could not list attachments of inbound email ${emailId} (${reason}); will retry`
    );
    this.name = 'InboundAttachmentsUnavailableError';
  }
}

/**
 * Verify Resend webhook signature using the official Svix library.
 * Resend uses Svix under the hood for webhook signing.
 *
 * The raw body buffer (captured in app.ts via express.json verify callback)
 * MUST be used — JSON.stringify(req.body) loses byte-for-byte fidelity.
 */
export function verifyWebhookSignature(req: Request): boolean {
  if (!env.RESEND_WEBHOOK_SECRET) return false;

  // Reject requests older than 5 minutes to prevent replay attacks
  const svixTimestamp = req.headers['svix-timestamp'] as string;
  if (svixTimestamp) {
    const timestampMs = parseInt(svixTimestamp, 10) * 1000;
    if (Math.abs(Date.now() - timestampMs) > 5 * 60 * 1000) {
      logger.warn('Webhook timestamp too old, possible replay attack');
      return false;
    }
  }

  try {
    const wh = new Webhook(env.RESEND_WEBHOOK_SECRET);
    const rawBody =
      ((req as any).rawBody as Buffer)?.toString('utf8') ||
      JSON.stringify(req.body);
    wh.verify(rawBody, req.headers as Record<string, string>);
    return true;
  } catch (err: any) {
    logger.warn('Webhook signature verification failed:', err.message);
    return false;
  }
}

/**
 * Find an email document by its Resend ID.
 */
export async function findEmailByResendId(resendId: string) {
  return Email.findOne({ resendId });
}

/** Statuses an earlier "sent" or "delayed" event must not overwrite. */
const FINAL_STATUSES: string[] = ['delivered', 'bounced', 'complained'];

/** Problem statuses that a "delivered" event must not overwrite. */
const PROBLEM_STATUSES: string[] = ['bounced', 'complained'];

/**
 * Set `status` unless the email already has one of `keep`. One atomic update,
 * so a "delivered" event processed at the same moment as a "complained" event
 * cannot overwrite it (events can arrive out of order or together).
 */
async function setStatusUnless(
  resendId: string,
  status: string,
  keep: string[],
  extra: Record<string, unknown> = {}
) {
  if (!resendId) return; // an empty filter would match some other email
  await Email.updateOne({ resendId }, [
    {
      $set: {
        ...extra,
        status: { $cond: [{ $in: ['$status', keep] }, '$status', status] },
      },
    },
  ]);
}

/**
 * Process an "email.sent" event — mark the email as sent.
 */
export async function handleEmailSent(data: { email_id: string }) {
  await setStatusUnless(data.email_id, 'sent', FINAL_STATUSES, {
    sentAt: { $ifNull: ['$sentAt', new Date()] },
  });
}

/**
 * Process an "email.delivered" event. Never hides a bounce or spam complaint.
 */
export async function handleEmailDelivered(data: { email_id: string }) {
  await setStatusUnless(data.email_id, 'delivered', PROBLEM_STATUSES, {
    deliveredAt: new Date(),
  });
}

/**
 * Process an "email.delivery_delayed" event.
 */
export async function handleEmailDelayed(data: { email_id: string }) {
  await setStatusUnless(data.email_id, 'delayed', FINAL_STATUSES);
}

/**
 * Process an "email.complained" event (spam report).
 */
export async function handleEmailComplained(data: { email_id: string }) {
  const email = await findEmailByResendId(data.email_id);
  if (email) {
    email.status = 'complained';
    await email.save();
    logger.warn(`Email marked as spam: ${data.email_id}`);
  }
}

/**
 * Process an "email.bounced" event.
 */
export async function handleEmailBounced(data: { email_id: string }) {
  const email = await findEmailByResendId(data.email_id);
  if (email) {
    email.status = 'bounced';
    email.bouncedAt = new Date();
    await email.save();
    logger.warn(`Email bounced: ${data.email_id}`);
  }
}

/**
 * Add one to an email's open or click count and stamp the time, as a single
 * atomic update. Reading the count and saving it back (the old way) lost
 * counts when several opens arrived at the same moment, because each request
 * read the same old value. `$ifNull` keeps older emails whose count is missing
 * or null working: they start from 0, as before.
 */
async function countEmailEvent(
  resendId: string | undefined,
  countField: 'openCount' | 'clickCount',
  timeField: 'openedAt' | 'clickedAt'
) {
  if (!resendId) return; // an empty filter would match some other email
  await Email.updateOne({ resendId }, [
    {
      $set: {
        [timeField]: new Date(),
        [countField]: { $add: [{ $ifNull: ['$' + countField, 0] }, 1] },
      },
    },
  ]);
}

/**
 * Process an "email.opened" event.
 */
export async function handleEmailOpened(data: { email_id: string }) {
  await countEmailEvent(data?.email_id, 'openCount', 'openedAt');
}

/**
 * Process an "email.clicked" event.
 */
export async function handleEmailClicked(data: { email_id: string }) {
  await countEmailEvent(data?.email_id, 'clickCount', 'clickedAt');
}

/** "Jane Doe <jane@x.com>" -> "jane@x.com" */
export function bareEmailAddress(sender: string): string {
  return (/<([^>]+)>/.exec(sender)?.[1] ?? sender).trim().toLowerCase();
}

/**
 * Copy an inbound email's attachments from Resend's expiring links to our own
 * storage. An attachment that cannot be copied keeps its current link.
 */
export async function keepAttachments(email: IEmailDocument): Promise<void> {
  let changed = false;
  for (const attachment of email.attachments) {
    if (!attachment.url || attachment.url.includes('res.cloudinary.com')) {
      continue;
    }
    if (attachment.size > MAX_KEPT_ATTACHMENT_BYTES) {
      logger.warn(`Inbound attachment too large to keep: ${attachment.filename}`);
      continue;
    }
    try {
      const response = await fetch(attachment.url);
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const buffer = Buffer.from(await response.arrayBuffer());
      const { url } = await uploadToCloudinary(
        { buffer, originalname: attachment.filename } as Express.Multer.File,
        'email-attachments',
        { keepFilename: true }
      );
      attachment.url = url;
      changed = true;
    } catch (error) {
      logger.error(`Could not keep attachment ${attachment.filename}`, {
        error: (error as Error).message,
      });
    }
  }
  if (changed) {
    // Leave older records' other fields and their position in the list alone.
    await email.save({ validateModifiedOnly: true, timestamps: false });
    broadcastEmail('email:updated', email);
  }
}

/**
 * Process an "email.received" event (inbound email).
 * Fetches full email content from Resend API, matches to candidate,
 * and stores both the email and creates a thread.
 */
export async function handleEmailReceived(
  data: { email_id: string; created_at?: string },
  eventCreatedAt?: string
) {
  const emailId = data.email_id;

  if (!emailId) {
    logger.error('No email_id in received event');
    return;
  }

  // Resend retries webhooks that time out or fail, so the same inbound email
  // can be delivered more than once. Store each one only once.
  if (await Email.exists({ direction: 'inbound', resendId: emailId })) {
    logger.info(`Inbound email ${emailId} already stored, skipping`);
    return;
  }

  logger.info(
    `Fetching full email content from Resend API for email_id: ${emailId}`
  );

  // Fetch the full email content from Resend API.
  // The webhook only contains metadata, not the actual email body.
  const { data: emailData, error: resendError } = await withResendTimeout(
    'get inbound email',
    resend.emails.receiving.get(emailId)
  );

  if (resendError || !emailData) {
    // Fail the webhook instead of returning normally. The server then answers
    // 500, the replay guard forgets the event, and Resend's retry fetches the
    // reply again. Returning here would mark the event done and lose the reply.
    logger.error('Failed to fetch email from Resend API:', resendError);
    throw new Error(
      `Could not fetch inbound email ${emailId} from Resend; will retry`
    );
  }

  const fromEmail = emailData.from;
  const toEmail = emailData.to;
  const subject = emailData.subject || 'No Subject';

  // The mailbox that actually receives replies is pinned to COMPANY_EMAIL:
  // `sendEmail` always sets Reply-To to it, because Resend only delivers inbound
  // mail for the verified domain's configured address. Reading this from
  // settings would silently stop ingest the moment an admin edited it.
  const systemEmail = env.COMPANY_EMAIL.toLowerCase();

  // Check if the email is addressed to or from our system email.
  const toEmails = Array.isArray(toEmail) ? toEmail : [toEmail];
  const isToSystemEmail = toEmails.some(
    (e: string) => e.toLowerCase() === systemEmail
  );

  if (!isToSystemEmail) {
    logger.info(
      `Email not addressed to system email (${systemEmail}), skipping`,
      { from: fromEmail, to: toEmails }
    );
    return;
  }

  const textBody = emailData.text || '';
  const htmlBody = emailData.html || '';

  // Extract metadata.
  const messageId = emailData.message_id;
  const inReplyTo =
    emailData.headers?.['in-reply-to'] || emailData.headers?.['In-Reply-To'];
  const references =
    emailData.headers?.['references'] || emailData.headers?.['References'];

  // Fetch attachments with download URLs.
  let processedAttachments: ProcessedAttachment[] = [];
  const attachmentMetadata = emailData.attachments || [];

  if (attachmentMetadata.length > 0) {
    logger.info(
      `Fetching ${attachmentMetadata.length} attachment(s) from Resend API`
    );

    const { data: attachmentsList, error: attachmentsError } =
      await withResendTimeout(
        'list inbound attachments',
        resend.emails.receiving.attachments.list({ emailId })
      ).catch((error: Error) => ({ data: null, error }));

    // The email says it has attachments but the list failed, hung or came back
    // empty. Nothing is stored yet, so failing the webhook is safe: the server
    // answers 500, the replay guard forgets the event, and Resend's retry
    // fetches the reply and its attachments again. Once the event is too old
    // to wait for more retries, store the reply without them instead (the
    // earlier behaviour), so the reply itself is never lost.
    const listMissing =
      !!attachmentsError ||
      !Array.isArray(attachmentsList?.data) ||
      attachmentsList.data.length === 0;
    if (listMissing) {
      const reason = attachmentsError
        ? (attachmentsError as { message?: string }).message || 'Resend error'
        : 'empty attachment list';
      if (shouldRetryAttachments(eventCreatedAt ?? data.created_at)) {
        logger.error('Failed to fetch attachments from Resend API; retrying', {
          emailId,
          reason,
        });
        throw new InboundAttachmentsUnavailableError(emailId, reason);
      }
      logger.error(
        'Failed to fetch attachments from Resend API; storing the reply WITHOUT them',
        { emailId, reason, expected: attachmentMetadata.length }
      );
    } else if (attachmentsList?.data) {
      processedAttachments = attachmentsList.data.map((att: any) => ({
        id: att.id,
        filename: att.filename,
        contentType: att.content_type,
        contentDisposition: att.content_disposition,
        contentId: att.content_id,
        size: att.size,
        downloadUrl: att.download_url,
        expiresAt: att.expires_at,
      }));
      logger.info(
        `Fetched ${processedAttachments.length} attachment(s) with download URLs`
      );
      if (processedAttachments.length < attachmentMetadata.length) {
        logger.warn('Resend listed fewer attachments than the email has', {
          emailId,
          listed: processedAttachments.length,
          expected: attachmentMetadata.length,
        });
      }
    }
  }

  logger.info(
    `Received email from ${fromEmail} to ${Array.isArray(toEmail) ? toEmail.join(', ') : toEmail}`,
    {
      subject,
      hasAttachments: processedAttachments.length > 0,
      attachmentCount: processedAttachments.length,
      messageId,
      inReplyTo,
      references,
    }
  );

  // The sender is the raw header ("Jane Doe <jane@x.com>"), but candidates and
  // outbound recipients are stored as bare addresses.
  const senderAddress = bareEmailAddress(fromEmail);

  // Try to find the candidate by sender email.
  const candidate = await Candidate.findOne({ email: senderAddress });

  // Determine thread ID based on inReplyTo or messageId.
  let threadId: string = inReplyTo || messageId || '';

  // Try to find the original email this is replying to.
  // Strategy 1: match by messageId (if outbound email stored it).
  let originalEmail = null;
  if (inReplyTo) {
    originalEmail = await Email.findOne({ messageId: inReplyTo });
  }

  // Strategy 2: if messageId match failed, try matching by finding the most
  // recent outbound email sent to this sender — replies are usually to the
  // email that was last received by that person.
  if (!originalEmail) {
    originalEmail = await Email.findOne({
      direction: 'outbound',
      to: senderAddress,
      status: { $in: ['sent', 'delivered'] },
    }).sort({ createdAt: -1 });
  }

  if (originalEmail?.threadId) {
    threadId = originalEmail.threadId;
  }

  // Sender not a candidate? Try to link via the original email's context, for
  // a candidate replying from a different address.
  let linkedCandidate = candidate;
  if (!linkedCandidate && originalEmail?.context?.candidateId) {
    try {
      linkedCandidate = await Candidate.findById(
        originalEmail.context.candidateId
      );
    } catch {
      // ID may be invalid — ignore.
    }
  }

  let context: Record<string, unknown> | undefined;
  if (linkedCandidate) {
    context = {
      candidateId: linkedCandidate._id,
      applicationId: originalEmail?.context?.applicationId || null,
      jobId: originalEmail?.context?.jobId || null,
      interviewId: originalEmail?.context?.interviewId || null,
    };
  } else {
    // Truly unknown — store for manual review.
    logger.warn(`Received email from unknown sender: ${fromEmail}`);

    // A reply from someone we booked an external meeting with is still
    // "unknown" to the ATS (not a candidate), but the Emails page marks it
    // as external so it stands out from other unmatched mail.
    const isExternalContact = await ExternalMeeting.exists({
      personEmail: senderAddress,
    });
    if (isExternalContact) context = { type: 'external_meeting' };
  }

  // Check again just before storing: a copy of this event handled while this
  // one waited on Resend may have stored the reply already.
  if (await Email.exists({ direction: 'inbound', resendId: emailId })) {
    logger.info(`Inbound email ${emailId} already stored, skipping`);
    return;
  }

  const inbound = await Email.create({
    direction: 'inbound',
    from: fromEmail,
    to: Array.isArray(toEmail) ? toEmail : [toEmail],
    subject,
    bodyHtml: htmlBody,
    bodyText: textBody,
    status: 'received',
    receivedAt: new Date(),
    resendId: emailId,
    threadId,
    ...(context && { context }),
    inReplyTo: inReplyTo || null,
    messageId: messageId || null,
    attachments: processedAttachments.map(att => ({
      filename: att.filename,
      url: att.downloadUrl,
      contentType: att.contentType,
      size: att.size,
    })),
  });
  broadcastEmail('email:created', inbound);

  logger.info('Stored inbound email', {
    candidateId: linkedCandidate?._id,
    threadId,
  });

  // Resend's download links expire. Copying happens after the record exists so
  // a slow download cannot make Resend time out and redeliver the webhook.
  if (inbound.attachments.length > 0) {
    keepAttachments(inbound).catch(error => {
      logger.error('Failed to keep inbound attachments', {
        emailId,
        error: (error as Error).message,
      });
    });
  }
}

/**
 * Route a webhook event to the appropriate handler.
 */
export async function processWebhookEvent(event: ResendWebhookEvent) {
  logger.info(`Processing Resend webhook: ${event.type}`, {
    eventId: event.data?.email_id,
  });

  switch (event.type) {
    case 'email.sent':
      await handleEmailSent(event.data);
      break;
    case 'email.delivered':
      await handleEmailDelivered(event.data);
      break;
    case 'email.delivery_delayed':
      await handleEmailDelayed(event.data);
      break;
    case 'email.complained':
      await handleEmailComplained(event.data);
      break;
    case 'email.bounced':
      await handleEmailBounced(event.data);
      break;
    case 'email.opened':
      await handleEmailOpened(event.data);
      break;
    case 'email.clicked':
      await handleEmailClicked(event.data);
      break;
    case 'email.received':
      await handleEmailReceived(event.data, event.created_at);
      break;
    default:
      logger.warn(`Unhandled webhook event type: ${event.type}`);
  }
}
