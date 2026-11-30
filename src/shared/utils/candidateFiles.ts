/**
 * Candidate files (resumes and portfolio files) are stored in Cloudinary as
 * `authenticated` raw assets, which Cloudinary serves only with a signature
 * (in any form, including `fl_attachment` and other flags). Their stored URL,
 * kept without a signature, does not open the file. People get a
 * file only through the signed-in API route
 * `GET /api/v1/ats/candidates/:id/files/:kind`, which checks the same access as
 * reading the candidate, then downloads the file from Cloudinary with a
 * short-lived signed link that never leaves the server.
 *
 * Files uploaded before this change are `upload` (public) assets until the
 * `migrate:private-resumes` script moves them; this module serves all types.
 */
import { v2 as cloudinary } from 'cloudinary';

export type CandidateFileKind = 'resume' | 'portfolio';

export interface StoredCloudinaryFile {
  resourceType: 'raw' | 'image' | 'video';
  /**
   * Cloudinary delivery type: `upload` is public; `private` protects only the
   * original file; `authenticated` needs a signature for every form.
   */
  type: 'upload' | 'private' | 'authenticated';
  publicId: string;
}

/** How long the server-side download link stays valid. */
const SIGNED_LINK_SECONDS = 60;

/**
 * The resource type, delivery type and public id of a stored Cloudinary URL
 * in this app's own cloud, or null for anything else (external links, other
 * clouds, malformed values).
 */
export function parseStoredFileUrl(
  url: string | null | undefined
): StoredCloudinaryFile | null {
  if (!url) return null;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:' || parsed.hostname !== 'res.cloudinary.com')
    return null;
  const cloud = process.env.CLOUDINARY_CLOUD_NAME;
  const m = parsed.pathname.match(
    /^\/([^/]+)\/(raw|image|video)\/(upload|private|authenticated)\/(?:s--[^/]+--\/)?(?:v\d+\/)?(.+)$/
  );
  if (!m || !cloud || m[1] !== cloud) return null;
  let publicId = m[4];
  try {
    publicId = decodeURIComponent(publicId);
  } catch {
    // Keep the raw path if decoding fails.
  }
  // Images and videos store their format separately; raw assets keep the
  // extension inside the public id.
  if (m[2] !== 'raw') publicId = publicId.replace(/\.[^.]+$/, '');
  return {
    resourceType: m[2] as StoredCloudinaryFile['resourceType'],
    type: m[3] as StoredCloudinaryFile['type'],
    publicId,
  };
}

/**
 * The URL the API hands to signed-in users for a candidate file: our own
 * route, which needs the user's token. Values that are not files in our
 * Cloudinary (empty, or an external link) are returned unchanged.
 */
export function toCandidateFileApiUrl<T extends string | null | undefined>(
  stored: T,
  candidateId: string,
  kind: CandidateFileKind
): T | string {
  if (!parseStoredFileUrl(stored)) return stored;
  const base = (process.env.API_PUBLIC_URL ?? '').replace(/\/+$/, '');
  return `${base}/api/v1/ats/candidates/${candidateId}/files/${kind}`;
}

/**
 * A URL the server can fetch the stored file from: a 60-second signed link to
 * Cloudinary's download API. It is used for public (not yet migrated) files
 * too, because it skips the CDN and so never sees a stale cached copy.
 * Null when the value is not a file in our Cloudinary.
 */
export function serverFetchUrl(
  stored: string | null | undefined
): string | null {
  const file = parseStoredFileUrl(stored);
  if (!file) return null;
  return cloudinary.utils.private_download_url(file.publicId, '', {
    resource_type: file.resourceType,
    type: file.type,
    expires_at: Math.floor(Date.now() / 1000) + SIGNED_LINK_SECONDS,
  });
}

/**
 * Cloudinary returns authenticated files with a permanent signature in the URL
 * (`/s--abc123--/`), which opens the file for anyone who has it. Store the URL
 * without it: the unsigned form identifies the file but does not open it.
 */
export function withoutSignature(url: string): string {
  return url.replace(/\/s--[^/]+--\//, '/');
}

const CONTENT_TYPES: Record<string, string> = {
  pdf: 'application/pdf',
  doc: 'application/msword',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
};

/** Content type for a served file, from its name; unknown types download. */
export function contentTypeFor(filename: string | null | undefined): string {
  const ext = (filename ?? '').split('.').pop()?.toLowerCase() ?? '';
  return CONTENT_TYPES[ext] ?? 'application/octet-stream';
}
