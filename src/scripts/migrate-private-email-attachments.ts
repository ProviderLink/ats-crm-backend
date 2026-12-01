/**
 * Make existing email attachments private in Cloudinary.
 *
 * Files that arrive by email, and files users attach to emails they send, are
 * stored under `ats/email-attachments/`. Before this change they were public
 * Cloudinary assets: anyone with the link could open them. New uploads are
 * now `authenticated` assets, which Cloudinary serves only with a signature in
 * any form. This script moves the files stored before that (public `upload`
 * ones, and any `private` ones, which Cloudinary still serves publicly with
 * flags like `fl_attachment`) and points every email that lists the file at
 * the new address. Files no email points at (uploaded in the send form but
 * never sent) are moved too.
 *
 * One file can be listed by several emails (a forwarded email lists the
 * original's files), so each file is moved once and every email that lists
 * it is updated.
 *
 * Every change is written to the `migration_private_email_attachments`
 * collection first, so `--undo` can put each file and each email back exactly
 * as it was.
 *
 * Usage (dry run is the default and changes nothing):
 *   pnpm migrate:private-email-attachments                                  # dry run
 *   pnpm migrate:private-email-attachments --apply --confirm-db=<db name>   # apply
 *   pnpm migrate:private-email-attachments --undo                           # undo dry run
 *   pnpm migrate:private-email-attachments --undo  --confirm-db=<db name>   # undo
 * Options:
 *   --email=<id>   only the files of this email (no unreferenced files); for
 *                  testing. Other emails that list the same file follow it.
 *
 * `--confirm-db` must match the database name the script connects to, so the
 * script cannot change a database by accident. Safe to run again: files
 * already moved are skipped.
 */
import { v2 as cloudinary } from 'cloudinary';
import dotenv from 'dotenv';
import mongoose from 'mongoose';
import { withoutSignature } from '../shared/utils/candidateFiles';

dotenv.config();

const args = process.argv.slice(2);
const arg = (name: string) =>
  args.find(a => a.startsWith(`--${name}=`))?.split('=')[1];
const APPLY = args.includes('--apply');
const UNDO = args.includes('--undo');
const CONFIRM_DB = arg('confirm-db');
const ONLY_EMAIL = arg('email');
// --undo needs --confirm-db too before it changes anything.
const APPLY_UNDO = UNDO && !!CONFIRM_DB;

const CLOUD = process.env.CLOUDINARY_CLOUD_NAME!;
cloudinary.config({
  cloud_name: CLOUD,
  api_key: process.env.CLOUDINARY_API_KEY!,
  api_secret: process.env.CLOUDINARY_API_SECRET!,
});

const FOLDER = 'ats/email-attachments/';
const BACKUP = 'migration_private_email_attachments';

/**
 * Delivery types that are NOT protected. `private` only protects the original
 * file: Cloudinary still serves it publicly with a flag such as
 * `fl_attachment` in the URL. `authenticated` needs a signature for every
 * form of the file.
 */
type Exposed = 'upload' | 'private';
const EXPOSED: Exposed[] = ['upload', 'private'];
type DeliveryType = Exposed | 'authenticated';

interface BackupRecord {
  publicId: string;
  /** Delivery type before the move. */
  fromType: Exposed;
  /** Every address the emails used for this file before the move. */
  oldUrls: string[];
  newUrl: string;
  /** Emails that listed the file when it was moved (empty: unreferenced). */
  emailIds: mongoose.Types.ObjectId[];
  migratedAt: Date;
}

/** Public id of a raw file in our email-attachment folder with this type. */
function publicIdOf(url: string, type: DeliveryType): string | null {
  const m = url
    .split('?')[0]
    .match(
      new RegExp(
        `^https://res\\.cloudinary\\.com/${CLOUD}/raw/${type}/(?:s--[^/]+--/)?(?:v\\d+/)?(.+)$`
      )
    );
  if (!m) return null;
  let id = m[1];
  try {
    id = decodeURIComponent(id);
  } catch {
    // keep the raw path
  }
  return id.startsWith(FOLDER) ? id : null;
}

const prefixRegex = (type: DeliveryType) =>
  `^https://res\\.cloudinary\\.com/${CLOUD}/raw/${type}/`;

const isNotFound = (e: unknown) =>
  /not found/i.test(
    String(
      (e as { error?: { message?: string }; message?: string })?.error
        ?.message ??
        (e as Error)?.message ??
        ''
    )
  );

/**
 * Change a raw file's delivery type and return its new URL. If an earlier run
 * already moved it, return the URL it has now.
 */
async function moveFile(
  publicId: string,
  from: DeliveryType,
  to: DeliveryType
): Promise<string> {
  try {
    const r = await cloudinary.uploader.rename(publicId, publicId, {
      resource_type: 'raw',
      type: from,
      to_type: to,
      invalidate: true,
    });
    return withoutSignature(r.secure_url as string);
  } catch (e) {
    if (!isNotFound(e)) throw e;
    const r = await cloudinary.api.resource(publicId, {
      resource_type: 'raw',
      type: to,
    });
    return withoutSignature(r.secure_url as string);
  }
}

async function listFiles(
  type: Exposed
): Promise<{ publicId: string; url: string }[]> {
  const out: { publicId: string; url: string }[] = [];
  let next_cursor: string | undefined;
  do {
    const page = await cloudinary.api.resources({
      resource_type: 'raw',
      type,
      prefix: FOLDER,
      max_results: 500,
      ...(next_cursor && { next_cursor }),
    });
    for (const r of page.resources)
      out.push({ publicId: r.public_id, url: r.secure_url });
    next_cursor = page.next_cursor;
  } while (next_cursor);
  return out;
}

/** Point every email that lists `from` at `to` instead. */
async function repoint(
  emails: mongoose.mongo.Collection,
  from: string,
  to: string
): Promise<number> {
  const res = await emails.updateMany(
    { 'attachments.url': from },
    { $set: { 'attachments.$[a].url': to } },
    { arrayFilters: [{ 'a.url': from }] }
  );
  return res.modifiedCount;
}

interface FileRefs {
  fromType: Exposed;
  oldUrls: Set<string>;
  emailIds: mongoose.Types.ObjectId[];
}

/** Files of the given delivery types that emails list, by public id. */
async function referencedFiles(
  emails: mongoose.mongo.Collection,
  types: DeliveryType[],
  onlyEmail?: string
): Promise<Map<string, FileRefs & { type: DeliveryType }>> {
  const filter: Record<string, unknown> = {
    $or: types.map(t => ({ 'attachments.url': { $regex: prefixRegex(t) } })),
  };
  if (onlyEmail) filter._id = new mongoose.Types.ObjectId(onlyEmail);
  const docs = await emails
    .find(filter, { projection: { attachments: 1 } })
    .toArray();
  const files = new Map<string, FileRefs & { type: DeliveryType }>();
  for (const doc of docs) {
    for (const a of (doc.attachments ?? []) as { url?: string }[]) {
      if (!a?.url) continue;
      const type = types.find(t => publicIdOf(a.url!, t));
      if (!type) continue;
      const publicId = publicIdOf(a.url, type)!;
      const entry = files.get(publicId) ?? {
        type,
        fromType: (type === 'authenticated' ? 'upload' : type) as Exposed,
        oldUrls: new Set<string>(),
        emailIds: [],
      };
      entry.oldUrls.add(a.url);
      if (!entry.emailIds.some(id => id.equals(doc._id)))
        entry.emailIds.push(doc._id);
      files.set(publicId, entry);
    }
  }
  return files;
}

async function apply(db: mongoose.mongo.Db) {
  const emails = db.collection('emails');
  const backup = db.collection<BackupRecord>(BACKUP);

  let files = await referencedFiles(emails, EXPOSED, ONLY_EMAIL);
  if (ONLY_EMAIL) {
    // Follow each file to every other email that lists it.
    const all = await referencedFiles(emails, EXPOSED);
    files = new Map([...files.keys()].map(id => [id, all.get(id)!]));
  }
  let moved = 0;
  let emailCount = 0;
  console.log(`Unprotected files listed by emails: ${files.size}`);

  for (const [publicId, f] of files) {
    const n = f.emailIds.length;
    if (!APPLY) {
      console.log(`  would move (${f.fromType}, ${n} email(s)): ${publicId}`);
      moved++;
      emailCount += n;
      continue;
    }
    const newUrl = await moveFile(publicId, f.fromType, 'authenticated');
    await backup.insertOne({
      publicId,
      fromType: f.fromType,
      oldUrls: [...f.oldUrls],
      newUrl,
      emailIds: f.emailIds,
      migratedAt: new Date(),
    });
    let updated = 0;
    for (const oldUrl of f.oldUrls)
      updated += await repoint(emails, oldUrl, newUrl);
    moved++;
    emailCount += updated;
    console.log(`  moved (${updated} email(s) updated): ${publicId}`);
  }

  let orphans = 0;
  if (!ONLY_EMAIL) {
    for (const fromType of EXPOSED) {
      for (const f of await listFiles(fromType)) {
        if (files.has(f.publicId)) continue;
        if (!APPLY) {
          console.log(`  would move unreferenced file (${fromType}): ${f.publicId}`);
          orphans++;
          continue;
        }
        const newUrl = await moveFile(f.publicId, fromType, 'authenticated');
        await backup.insertOne({
          publicId: f.publicId,
          fromType,
          oldUrls: [f.url],
          newUrl,
          emailIds: [],
          migratedAt: new Date(),
        });
        orphans++;
        console.log(`  moved unreferenced file: ${f.publicId}`);
      }
    }
  }
  console.log(
    `${APPLY ? 'Moved' : 'Would move'} ${moved} file(s) listed by ${emailCount} email(s), and ${orphans} unreferenced file(s), to authenticated (login-only).`
  );
}

async function undo(db: mongoose.mongo.Db) {
  const emails = db.collection('emails');
  const backup = db.collection<BackupRecord>(BACKUP);
  const filter = ONLY_EMAIL
    ? { emailIds: new mongoose.Types.ObjectId(ONLY_EMAIL) }
    : {};
  const records = await backup.find(filter).toArray();
  console.log(`Backup records to undo: ${records.length}`);

  for (const r of records) {
    if (!APPLY_UNDO) {
      console.log(
        `  would restore (${r.emailIds.length} email(s)): ${r.publicId}`
      );
      continue;
    }
    // Always back to public: that is what the previous code can read.
    const publicUrl = await moveFile(r.publicId, 'authenticated', 'upload');
    // Files that were public get their exact old address back.
    const restoredUrl = r.fromType === 'upload' ? r.oldUrls[0] : publicUrl;
    const updated = await repoint(emails, r.newUrl, restoredUrl);
    await backup.deleteOne({
      _id: (r as unknown as { _id: mongoose.Types.ObjectId })._id,
    });
    console.log(`  restored (${updated} email(s) updated): ${r.publicId}`);
  }

  // Files stored after the new code went live are login-only and have no
  // backup record. Make the ones emails list public too, so the previous code
  // can read them.
  const newer = await referencedFiles(
    emails,
    ['authenticated', 'private'],
    ONLY_EMAIL
  );
  for (const [publicId, f] of newer) {
    if (!APPLY_UNDO) {
      console.log(
        `  would make public (stored after the change, ${f.emailIds.length} email(s)): ${publicId}`
      );
      continue;
    }
    const publicUrl = await moveFile(publicId, f.type, 'upload');
    let updated = 0;
    for (const url of f.oldUrls) updated += await repoint(emails, url, publicUrl);
    console.log(
      `  made public (stored after the change, ${updated} email(s) updated): ${publicId}`
    );
  }
  console.log(
    APPLY_UNDO ? 'Undo complete.' : 'Dry run of undo: nothing changed.'
  );
}

async function main() {
  if (!process.env.MONGODB_URI || !CLOUD)
    throw new Error('MONGODB_URI and CLOUDINARY_* must be set');
  if (ONLY_EMAIL && !mongoose.isValidObjectId(ONLY_EMAIL))
    throw new Error(`--email=${ONLY_EMAIL} is not a valid id. Nothing was changed.`);
  await mongoose.connect(process.env.MONGODB_URI);
  const db = mongoose.connection.db!;
  console.log(`Database: ${db.databaseName}   Cloudinary cloud: ${CLOUD}`);
  console.log(
    `Mode: ${UNDO ? (APPLY_UNDO ? 'UNDO' : 'undo dry run') : APPLY ? 'APPLY' : 'dry run'}${ONLY_EMAIL ? `   email: ${ONLY_EMAIL}` : ''}`
  );
  if ((APPLY || UNDO) && CONFIRM_DB && CONFIRM_DB !== db.databaseName) {
    throw new Error(
      `--confirm-db=${CONFIRM_DB} does not match the connected database "${db.databaseName}". Nothing was changed.`
    );
  }
  if (APPLY && !CONFIRM_DB) {
    throw new Error(
      `--apply needs --confirm-db=${db.databaseName}. Nothing was changed.`
    );
  }
  if (APPLY && UNDO) throw new Error('Use --apply or --undo, not both.');

  if (UNDO) await undo(db);
  else await apply(db);
}

main()
  .catch(e => {
    console.error('Failed:', e?.error?.message ?? e?.message ?? e);
    process.exitCode = 1;
  })
  .finally(() => mongoose.disconnect());
