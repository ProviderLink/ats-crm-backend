import { Resend } from 'resend';
import { env } from '../../config/env';
import AppError from './AppError';
import { downloadStoredFile } from './emailAttachmentFiles';
import { getEmailSenderIdentity } from './emailSender';
import logger from './logger';

const resend = new Resend(env.RESEND_API_KEY);

export const substituteVariables = (
  template: string,
  variables: Record<string, string>
): string => {
  return template.replace(/\{\{(\w+)\}\}/g, (match, key) => {
    return variables[key] !== undefined ? variables[key] : match;
  });
};

/**
 * Attachments as Resend takes them. Files in our own (login-only) storage are
 * downloaded here and sent as bytes, so no link to them leaves the server;
 * any other https link is passed on for Resend to fetch, as before.
 */
export async function toResendAttachments(
  attachments: { filename: string; url: string }[] | undefined
): Promise<
  ({ filename: string; content: Buffer } | { filename: string; path: string })[]
  | undefined
> {
  if (!attachments?.length) return undefined;
  return Promise.all(
    attachments.map(async a => {
      let content: Buffer | null;
      try {
        content = await downloadStoredFile(a.url);
      } catch (error) {
        logger.error('Could not load an email attachment for sending', {
          filename: a.filename,
          error: (error as Error).message,
        });
        throw new AppError(
          500,
          'EMAIL_SEND_FAILED',
          `Could not attach ${a.filename}`
        );
      }
      return content
        ? { filename: a.filename, content }
        : { filename: a.filename, path: a.url };
    })
  );
}

export const sendEmail = async (params: {
  to: string[];
  cc?: string[];
  bcc?: string[];
  subject: string;
  html: string;
  text?: string;
  replyTo?: string;
  attachments?: { filename: string; url: string }[];
}): Promise<{ id: string }> => {
  const { fromEmail, fromName, replyTo } = await getEmailSenderIdentity();
  const from = `${fromName} <${fromEmail}>`;
  const attachments = await toResendAttachments(params.attachments);

  const { data, error } = await resend.emails.send({
    from,
    to: params.to,
    cc: params.cc,
    bcc: params.bcc,
    subject: params.subject,
    html: params.html,
    text: params.text,
    attachments,
    // Always reply to the workspace mailbox so the inbound webhook keeps
    // matching candidate replies against their thread. An explicit caller
    // value still wins.
    replyTo: params.replyTo ?? replyTo,
  });

  if (error || !data) {
    logger.error('Failed to send email via Resend', {
      error,
      to: params.to,
      subject: params.subject,
      from,
    });
    throw new AppError(
      500,
      'EMAIL_SEND_FAILED',
      error?.message || 'Failed to send email'
    );
  }

  return { id: data.id };
};
