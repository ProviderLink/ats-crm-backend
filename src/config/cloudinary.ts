import { v2 as cloudinary } from 'cloudinary';
import { AppError } from '../shared/utils/AppError';
import { withoutSignature } from '../shared/utils/candidateFiles';
import { env } from './env';

cloudinary.config({
  cloud_name: env.CLOUDINARY_CLOUD_NAME,
  api_key: env.CLOUDINARY_API_KEY,
  api_secret: env.CLOUDINARY_API_SECRET,
});

export const uploadToCloudinary = async (
  file: Express.Multer.File,
  folder: 'resumes' | 'avatars' | 'logos' | 'portfolios' | 'email-attachments',
  options: { keepFilename?: boolean } = {}
): Promise<{ url: string; publicId: string }> => {
  const resourceType =
    folder === 'resumes' ||
    folder === 'portfolios' ||
    folder === 'email-attachments'
      ? 'raw'
      : 'image';
  // Candidate files are login-only: Cloudinary serves an `authenticated` asset
  // only with a signature, in any form. (`private` is not enough: it protects
  // the original only, and `fl_attachment` URLs still open it.) People get the
  // files through the signed-in API (see shared/utils/candidateFiles.ts and
  // shared/utils/emailAttachmentFiles.ts).
  const isPrivate =
    folder === 'resumes' ||
    folder === 'portfolios' ||
    folder === 'email-attachments';
  try {
    const result = await new Promise<{ secure_url: string; public_id: string }>(
      (resolve, reject) => {
        const stream = cloudinary.uploader.upload_stream(
          {
            folder: `ats/${folder}`,
            resource_type: resourceType,
            ...(isPrivate && { type: 'authenticated' as const }),
            // Raw files only keep their extension if it is in the public id.
            ...(options.keepFilename && {
              filename_override: file.originalname,
              use_filename: true,
            }),
          },
          (error, result) => {
            if (error || !result)
              reject(error ?? new Error('No result returned'));
            else resolve(result);
          }
        );
        stream.end(file.buffer);
      }
    );
    return {
      url: isPrivate ? withoutSignature(result.secure_url) : result.secure_url,
      publicId: result.public_id,
    };
  } catch {
    throw new AppError(500, 'FILE_UPLOAD_FAILED', 'File upload failed');
  }
};

export const deleteFromCloudinary = async (
  publicId: string,
  resourceType: 'raw' | 'image' = 'image',
  type: 'upload' | 'private' | 'authenticated' = 'upload'
): Promise<void> => {
  try {
    const result = await cloudinary.uploader.destroy(publicId, {
      resource_type: resourceType,
      type,
    });
    if (result?.result !== 'ok') {
      console.warn('Cloudinary delete did not report ok:', publicId, result);
    }
  } catch (error) {
    console.error('Failed to delete file from Cloudinary:', error);
  }
};

export default cloudinary;
