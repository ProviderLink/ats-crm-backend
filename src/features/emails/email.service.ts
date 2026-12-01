import {
  cachedList,
  invalidateListsForRoom,
} from '../../shared/utils/listCache';
import mongoose from 'mongoose';
import { env } from '../../config/env';
import AppError from '../../shared/utils/AppError';
import {
  sendEmail as sendEmailUtil,
  substituteVariables,
} from '../../shared/utils/email';
import { parseStoredFileUrl } from '../../shared/utils/candidateFiles';
import {
  isStoredEmailAttachment,
  parseEmailAttachmentApiUrl,
} from '../../shared/utils/emailAttachmentFiles';
import { broadcastEmail } from './email.realtime';
import Email from './email.model';
import type { IEmail, IEmailAttachment, SendEmailInput } from './email.types';

/**
 * Turn the attachments a user sends into what is stored and sent:
 * - our attachment API URL (a forwarded email's file) becomes the stored file
 *   of that email;
 * - a file in our storage is accepted only from the email-attachment folder,
 *   so the send form cannot be used to mail out other stored files such as
 *   resumes by guessing their address;
 * - any other https link is kept as it is (Resend fetches it), as before.
 */
export async function resolveAttachments(
  attachments: IEmailAttachment[] | undefined
): Promise<IEmailAttachment[]> {
  const out: IEmailAttachment[] = [];
  for (const a of attachments ?? []) {
    const ref = parseEmailAttachmentApiUrl(a.url);
    if (ref) {
      const source = await Email.findById(ref.emailId).select('attachments');
      const stored = source?.attachments?.[ref.index];
      if (!stored?.url) {
        throw new AppError(
          400,
          'VALIDATION_ERROR',
          `Attachment ${a.filename} was not found`
        );
      }
      out.push({ ...a, url: stored.url });
      continue;
    }
    if (parseStoredFileUrl(a.url) && !isStoredEmailAttachment(a.url)) {
      throw new AppError(
        400,
        'VALIDATION_ERROR',
        `Attachment ${a.filename} is not an email attachment`
      );
    }
    out.push(a);
  }
  return out;
}

const loadGetAllEmails = async (filters: {
  candidateId?: string;
  jobId?: string;
  applicationId?: string;
  status?: string;
  direction?: string;
  threadId?: string;
  search?: string;
  page?: number;
  limit?: number;
}) => {
  const query: Record<string, unknown> = {};

  if (filters.candidateId) query['context.candidateId'] = filters.candidateId;
  if (filters.jobId) query['context.jobId'] = filters.jobId;
  if (filters.applicationId)
    query['context.applicationId'] = filters.applicationId;
  if (filters.status) query['status'] = filters.status;
  if (filters.direction) query['direction'] = filters.direction;
  if (filters.threadId) query['threadId'] = filters.threadId;

  const search = filters.search?.trim();
  if (search) {
    const rx = new RegExp(search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
    query['$or'] = [{ subject: rx }, { from: rx }, { to: rx }];
  }

  const page = filters.page ?? 1;
  const limit = filters.limit ?? 20;
  const skip = (page - 1) * limit;

  const [emails, total] = await Promise.all([
    Email.find(query).sort({ createdAt: -1 }).skip(skip).limit(limit),
    Email.countDocuments(query),
  ]);

  return {
    emails: emails.map(e => e.toSafeObject()),
    total,
    page,
    limit,
    totalPages: Math.ceil(total / limit),
  };
};

export const getEmailById = async (id: string): Promise<IEmail> => {
  const email = await Email.findById(id);
  if (!email) throw new AppError(404, 'EMAIL_NOT_FOUND', 'Email not found');
  return email.toSafeObject();
};

export const getEmailThread = async (threadId: string): Promise<IEmail[]> => {
  const emails = await Email.find({ threadId }).sort({ createdAt: 1 });
  return emails.map(e => e.toSafeObject());
};

export const sendEmail = async (input: SendEmailInput): Promise<IEmail> => {
  let subject = input.subject;
  let bodyHtml = input.bodyHtml;
  if (input.variables) {
    subject = substituteVariables(subject, input.variables);
    bodyHtml = substituteVariables(bodyHtml, input.variables);
  }

  const threadId = input.threadId ?? new mongoose.Types.ObjectId().toString();
  const attachments = await resolveAttachments(input.attachments);

  const email = await Email.create({
    direction: 'outbound',
    from: env.COMPANY_EMAIL,
    to: input.to,
    cc: input.cc ?? [],
    bcc: input.bcc ?? [],
    subject,
    bodyHtml,
    bodyText: input.bodyText ?? '',
    status: 'pending',
    threadId,
    inReplyTo: input.inReplyTo ?? null,
    templateId: input.templateId ?? null,
    context: input.context ?? {},
    sentBy: input.sentBy ?? null,
    attachments,
  });

  try {
    const result = await sendEmailUtil({
      to: input.to,
      cc: input.cc,
      bcc: input.bcc,
      subject,
      html: bodyHtml,
      text: input.bodyText,
      attachments,
    });
    email.status = 'sent';
    email.resendId = result.id;
    email.sentAt = new Date();
    await email.save();
  } catch (error) {
    email.status = 'failed';
    email.failedAt = new Date();
    email.failureReason =
      error instanceof Error ? error.message : 'Unknown error';
    await email.save();
  }

  broadcastEmail('email:created', email);
  return email.toSafeObject();
};

/**
 * True when an application confirmation for this job has already gone to this
 * candidate or this address. Earlier attempts that failed to send don't count.
 */
export const hasApplicationConfirmation = async (input: {
  candidateId: string;
  email: string;
  jobId: string;
}): Promise<boolean> => {
  const escaped = input.email.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const sameAddress = new RegExp('^' + escaped + '$', 'i');
  const found = await Email.exists({
    'context.type': 'application_confirmation',
    'context.jobId': input.jobId,
    status: { $ne: 'failed' },
    $or: [{ 'context.candidateId': input.candidateId }, { to: sameAddress }],
  });
  return found !== null;
};

export const markEmailAsRead = async (id: string): Promise<IEmail> => {
  const email = await Email.findByIdAndUpdate(
    id,
    { isRead: true },
    { new: true }
  );
  if (!email) throw new AppError(404, 'EMAIL_NOT_FOUND', 'Email not found');

  broadcastEmail('email:updated', email);
  return email.toSafeObject();
};

export const deleteEmail = async (id: string): Promise<void> => {
  const email = await Email.findByIdAndDelete(id);
  if (!email) throw new AppError(404, 'EMAIL_NOT_FOUND', 'Email not found');
  // Drop cached email lists so the deleted email disappears at once.
  invalidateListsForRoom('emails');
};

export const resendEmail = async (id: string): Promise<IEmail> => {
  const email = await Email.findById(id);
  if (!email) throw new AppError(404, 'EMAIL_NOT_FOUND', 'Email not found');

  if (email.status !== 'failed') {
    throw new AppError(
      400,
      'VALIDATION_ERROR',
      'Only failed emails can be resent'
    );
  }

  email.status = 'pending';

  try {
    const result = await sendEmailUtil({
      to: email.to,
      cc: email.cc,
      bcc: email.bcc,
      subject: email.subject,
      html: email.bodyHtml,
      text: email.bodyText,
      attachments: email.attachments.map(a => ({
        filename: a.filename,
        url: a.url,
      })),
    });
    email.status = 'sent';
    email.resendId = result.id;
    email.sentAt = new Date();
    await email.save();
  } catch (error) {
    email.status = 'failed';
    email.failedAt = new Date();
    email.failureReason =
      error instanceof Error ? error.message : 'Unknown error';
    await email.save();
  }

  broadcastEmail('email:updated', email);
  return email.toSafeObject();
};

export const getAllEmails = (
  filters: Parameters<typeof loadGetAllEmails>[0]
): ReturnType<typeof loadGetAllEmails> =>
  cachedList('emails', ['emails', 'candidates'], filters, () =>
    loadGetAllEmails(filters)
  );
