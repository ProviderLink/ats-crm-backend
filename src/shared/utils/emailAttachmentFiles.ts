/**
 * Email attachments (files that arrive by email, and files a user attaches to
 * an email they send) are stored in Cloudinary as `authenticated` raw assets
 * under `ats/email-attachments/`, the same way as resumes (see
 * candidateFiles.ts). Their stored URL, kept without a signature, does not
 * open the file.
 *
 * People get a file only through the signed-in API route
 * `GET /api/v1/ats/emails/:id/attachments/:index`, which checks the same
 * access as reading the email, then downloads the file from Cloudinary with a
 * short-lived signed link that never leaves the server. When an email is sent
 * with such a file, the server downloads it and hands Resend the bytes, so no
 * link to the file leaves the server either.
 *
 * Files stored before this change are public `upload` assets until the
 * `migrate:private-email-attachments` script moves them; this module serves
 * all types.
 */
import { parseStoredFileUrl, serverFetchUrl } from './candidateFiles';

export const EMAIL_ATTACHMENT_FOLDER = 'ats/email-attachments/';

const apiBase = () => (process.env.API_PUBLIC_URL ?? '').replace(/\/+$/, '');

/** True when the value is a file in our Cloudinary's email-attachment folder. */
export function isStoredEmailAttachment(
  url: string | null | undefined
): boolean {
  const file = parseStoredFileUrl(url);
  return !!file && file.publicId.startsWith(EMAIL_ATTACHMENT_FOLDER);
}

/**
 * The URL the API hands to signed-in users for an email attachment: our own
 * route, which needs the user's token. Values that are not files in our
 * Cloudinary (empty, or another host such as an unkept Resend link) are
 * returned unchanged.
 */
export function toEmailAttachmentApiUrl(
  stored: string,
  emailId: string,
  index: number
): string {
  if (!parseStoredFileUrl(stored)) return stored;
  return `${apiBase()}/api/v1/ats/emails/${emailId}/attachments/${index}`;
}

/**
 * The email id and attachment index of one of our own attachment API URLs (as
 * handed out by `toEmailAttachmentApiUrl`), or null for anything else. Used
 * when a user forwards an email: the client sends back the API URL, and the
 * server swaps it for the stored file.
 */
export function parseEmailAttachmentApiUrl(
  url: string | null | undefined
): { emailId: string; index: number } | null {
  if (!url) return null;
  const base = apiBase();
  if (!base) return null;
  const prefix = `${base}/api/v1/ats/emails/`;
  if (!url.startsWith(prefix)) return null;
  const m = url
    .slice(prefix.length)
    .match(/^([a-f\d]{24})\/attachments\/(\d{1,2})$/i);
  if (!m) return null;
  return { emailId: m[1], index: Number(m[2]) };
}

/**
 * Download a stored file in our Cloudinary as bytes (through a 60-second
 * signed link). Null when the value is not a file in our Cloudinary.
 * Throws when the download fails.
 */
export async function downloadStoredFile(
  stored: string | null | undefined
): Promise<Buffer | null> {
  const fetchUrl = serverFetchUrl(stored);
  if (!fetchUrl) return null;
  const res = await fetch(fetchUrl, { signal: AbortSignal.timeout(20_000) });
  if (!res.ok) throw new Error(`Stored file download failed: HTTP ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
}
