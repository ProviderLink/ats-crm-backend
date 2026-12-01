import { Request, Response } from 'express';
import catchAsync from '../../shared/utils/catchAsync';
import { sendSuccess } from '../../shared/utils/response';
import { uploadToCloudinary } from '../../config/cloudinary';
import { AppError } from '../../shared/utils/AppError';
import { contentTypeFor } from '../../shared/utils/candidateFiles';
import { assertCandidateVisible } from '../../shared/utils/candidateScope';
import { downloadStoredFile } from '../../shared/utils/emailAttachmentFiles';
import logger from '../../shared/utils/logger';
import Email from './email.model';
import * as emailService from './email.service';

export const getAllEmails = catchAsync(async (req: Request, res: Response) => {
  const {
    candidateId,
    jobId,
    applicationId,
    status,
    direction,
    threadId,
    search,
    page,
    limit,
  } = req.query;

  const result = await emailService.getAllEmails({
    candidateId: candidateId as string | undefined,
    jobId: jobId as string | undefined,
    applicationId: applicationId as string | undefined,
    status: status as string | undefined,
    direction: direction as string | undefined,
    threadId: threadId as string | undefined,
    search: typeof search === 'string' ? search : undefined,
    page: page ? Number(page) : undefined,
    limit: limit ? Number(limit) : undefined,
  });

  sendSuccess(res, result.emails, 'Emails retrieved', 200, {
    total: result.total,
    page: result.page,
    limit: result.limit,
    totalPages: result.totalPages,
  });
});

export const getEmailById = catchAsync(async (req: Request, res: Response) => {
  const { id } = req.params;
  const email = await emailService.getEmailById(id);
  sendSuccess(res, email, 'Email retrieved', 200);
});

export const getEmailThread = catchAsync(
  async (req: Request, res: Response) => {
    const { threadId } = req.params;
    const emails = await emailService.getEmailThread(threadId);
    sendSuccess(res, emails, 'Email thread retrieved', 200);
  }
);

export const sendEmail = catchAsync(async (req: Request, res: Response) => {
  const sentBy = req.user!._id;
  const email = await emailService.sendEmail({ ...req.body, sentBy });
  sendSuccess(
    res,
    email,
    email.status === 'sent'
      ? 'Email sent successfully'
      : 'Email queued but delivery failed',
    201
  );
});

export const resendEmail = catchAsync(async (req: Request, res: Response) => {
  const { id } = req.params;
  const email = await emailService.resendEmail(id);
  sendSuccess(
    res,
    email,
    email.status === 'sent'
      ? 'Email resent successfully'
      : 'Email resend failed',
    200
  );
});

export const markAsRead = catchAsync(async (req: Request, res: Response) => {
  const { id } = req.params;
  const email = await emailService.markEmailAsRead(id);
  sendSuccess(res, email, 'Email marked as read', 200);
});

export const deleteEmail = catchAsync(async (req: Request, res: Response) => {
  const { id } = req.params;
  await emailService.deleteEmail(id);
  sendSuccess(res, null, 'Email deleted', 200);
});

export const uploadAttachment = catchAsync(
  async (req: Request, res: Response) => {
    if (!req.file) {
      throw new AppError(400, 'FILE_REQUIRED', 'No file uploaded');
    }
    const { url } = await uploadToCloudinary(req.file, 'email-attachments');
    sendSuccess(
      res,
      {
        filename: req.file.originalname,
        url,
        contentType: req.file.mimetype,
        size: req.file.size,
      },
      'Attachment uploaded',
      201
    );
  }
);

/**
 * GET /:id/attachments/:index — stream one attachment of an email to a
 * signed-in user who may read emails. The file itself is login-only in
 * Cloudinary; this is the only way to open it.
 */
export const getEmailAttachment = catchAsync(
  async (req: Request, res: Response) => {
    const { id } = req.params;
    const index = Number(req.params.index);
    const email = await Email.findById(id).select('attachments context');
    if (!email) {
      throw new AppError(404, 'EMAIL_NOT_FOUND', 'Email not found');
    }
    // Defence in depth: a user limited to some candidates (who today has no
    // email access at all) never gets another candidate's files.
    if (email.context?.candidateId) {
      await assertCandidateVisible(req.user!, email.context.candidateId, {
        code: 'FILE_NOT_FOUND',
        message: 'File not found',
      });
    }
    const attachment = email.attachments?.[index];
    let body: Buffer | null = null;
    try {
      body = await downloadStoredFile(attachment?.url);
    } catch (error) {
      logger.error('Email attachment download failed', {
        emailId: id,
        index,
        error: (error as Error).message,
      });
    }
    if (!attachment || !body) {
      throw new AppError(404, 'FILE_NOT_FOUND', 'File not found');
    }
    const filename = attachment.filename || 'attachment';
    res.set({
      'Content-Type': contentTypeFor(filename),
      'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(filename)}`,
      'Cache-Control': 'private, no-store',
      'X-Content-Type-Options': 'nosniff',
    });
    res.status(200).send(body);
  }
);
