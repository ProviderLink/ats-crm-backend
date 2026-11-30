/**
 * Make existing resume and portfolio files private in Cloudinary.
 *
 * Before the resume lock-down, resumes (`ats/resumes/`) and portfolio files
 * (`ats/portfolios/`) were uploaded as public Cloudinary assets: anyone with the
 * link could open them. New uploads are now `authenticated` assets, which
 * Cloudinary serves only with a signature in any form. This script moves the
 * files uploaded before that (public `upload` ones, and any `private` ones,
 * which Cloudinary still serves publicly with flags like `fl_attachment`) and
 * points each candidate at the new address. Files no candidate points at any
 * more (old resumes kept after a re-application) are moved too.
 *
 * Every change is written to the `migration_private_resumes` collection first,
 * so `--undo` can put each file and each candidate back exactly as it was.
 *
 * Usage (dry run is the default and changes nothing):
 *   pnpm migrate:private-resumes                                  # dry run
 *   pnpm migrate:private-resumes --apply --confirm-db=<db name>   # apply
 *   pnpm migrate:private-resumes --undo  --confirm-db=<db name>   # undo
 * Options:
 *   --candidate=<id>   only this candidate (no unreferenced files); for testing
 *
 * `--confirm-db` must match the database name the script connects to, so the
 * script cannot run against a database by accident. Safe to run again: files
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
const ONLY_CANDIDATE = arg('candidate');

const CLOUD = process.env.CLOUDINARY_CLOUD_NAME!;
cloudinary.config({
  cloud_name: CLOUD,
  api_key: process.env.CLOUDINARY_API_KEY!,
  api_secret: process.env.CLOUDINARY_API_SECRET!,
});

const FIELDS = ['resumeUrl', 'portfolioFileUrl'] as const;
type Field = (typeof FIELDS)[number];
const FOLDERS = ['ats/resumes/', 'ats/portfolios/'];
const BACKUP = 'migration_private_resumes';

interface BackupRecord {
  candidateId: mongoose.Types.ObjectId | null;
  field: Field | null;
  publicId: string;
  /** Delivery type before the move: `upload` (public) or `private`. */
  fromType?: Exposed;
  oldUrl: string;
  newUrl: string;
  migratedAt: Date;
}

/**
 * Delivery types that are NOT protected. `private` only protects the original
 * file: Cloudinary still serves it publicly with a flag such as
 * `fl_attachment` in the URL. `authenticated` needs a signature for every
 * form of the file.
 */
type Exposed = 'upload' | 'private';
const EXPOSED: Exposed[] = ['upload', 'private'];
type DeliveryType = Exposed | 'authenticated';

/** Public id of a raw file in our cloud with the given delivery type. */
function publicIdOf(url: string, type: DeliveryType): string | null {
  const m = url
    .split('?')[0]
    .match(
      new RegExp(
        `^https://res\\.cloudinary\\.com/${CLOUD}/raw/${type}/(?:s--[^/]+--/)?(?:v\\d+/)?(.+)$`
      )
    );
  if (!m) return null;
  try {
    return decodeURIComponent(m[1]);
  } catch {
    return m[1];
  }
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
  prefix: string,
  type: Exposed
): Promise<{ publicId: string; url: string }[]> {
  const out: { publicId: string; url: string }[] = [];
  let next_cursor: string | undefined;
  do {
    const page = await cloudinary.api.resources({
      resource_type: 'raw',
      type,
      prefix,
      max_results: 500,
      ...(next_cursor && { next_cursor }),
    });
    for (const r of page.resources)
      out.push({ publicId: r.public_id, url: r.secure_url });
    next_cursor = page.next_cursor;
  } while (next_cursor);
  return out;
}

async function apply(db: mongoose.mongo.Db) {
  const candidates = db.collection('candidates');
  const backup = db.collection<BackupRecord>(BACKUP);
  const filter: Record<string, unknown> = {
    $or: FIELDS.flatMap(f =>
      EXPOSED.map(t => ({ [f]: { $regex: prefixRegex(t) } }))
    ),
  };
  if (ONLY_CANDIDATE) filter._id = new mongoose.Types.ObjectId(ONLY_CANDIDATE);

  const docs = await candidates
    .find(filter, { projection: { resumeUrl: 1, portfolioFileUrl: 1 } })
    .toArray();
  let moved = 0;
  const done = new Set<string>();
  console.log(`Candidates with an unprotected file: ${docs.length}`);

  for (const doc of docs) {
    for (const field of FIELDS) {
      const oldUrl = doc[field] as string | null;
      const fromType = EXPOSED.find(t => oldUrl && publicIdOf(oldUrl, t));
      const publicId = fromType ? publicIdOf(oldUrl!, fromType) : null;
      if (!oldUrl || !fromType || !publicId) continue;
      if (!APPLY) {
        console.log(
          `  would move ${doc._id} ${field} (${fromType}): ${publicId}`
        );
        done.add(publicId);
        moved++;
        continue;
      }
      const newUrl = await moveFile(publicId, fromType, 'authenticated');
      await backup.insertOne({
        candidateId: doc._id,
        field,
        publicId,
        fromType,
        oldUrl,
        newUrl,
        migratedAt: new Date(),
      });
      await candidates.updateOne(
        { _id: doc._id, [field]: oldUrl },
        { $set: { [field]: newUrl } }
      );
      done.add(publicId);
      moved++;
      console.log(`  moved ${doc._id} ${field}: ${publicId}`);
    }
  }

  let orphans = 0;
  if (!ONLY_CANDIDATE) {
    for (const folder of FOLDERS) {
      for (const fromType of EXPOSED) {
        for (const f of await listFiles(folder, fromType)) {
          if (done.has(f.publicId)) continue;
          if (!APPLY) {
            console.log(
              `  would move unreferenced file (${fromType}): ${f.publicId}`
            );
            orphans++;
            continue;
          }
          const newUrl = await moveFile(f.publicId, fromType, 'authenticated');
          await backup.insertOne({
            candidateId: null,
            field: null,
            publicId: f.publicId,
            fromType,
            oldUrl: f.url,
            newUrl,
            migratedAt: new Date(),
          });
          orphans++;
          console.log(`  moved unreferenced file: ${f.publicId}`);
        }
      }
    }
  }
  console.log(
    `${APPLY ? 'Moved' : 'Would move'} ${moved} candidate file(s) and ${orphans} unreferenced file(s) to authenticated (login-only).`
  );
}

async function undo(db: mongoose.mongo.Db) {
  const candidates = db.collection('candidates');
  const backup = db.collection<BackupRecord>(BACKUP);
  const filter = ONLY_CANDIDATE
    ? { candidateId: new mongoose.Types.ObjectId(ONLY_CANDIDATE) }
    : {};
  const records = await backup.find(filter).toArray();
  console.log(`Backup records to undo: ${records.length}`);

  for (const r of records) {
    if (!APPLY_UNDO) {
      console.log(
        `  would restore ${r.candidateId ?? '(unreferenced)'} ${r.field ?? ''}: ${r.publicId}`
      );
      continue;
    }
    // Always back to public: that is what the previous code can read.
    const publicUrl = await moveFile(r.publicId, 'authenticated', 'upload');
    if (r.candidateId && r.field) {
      // Files that were public get their exact old URL back.
      const restoredUrl =
        (r.fromType ?? 'upload') === 'upload' ? r.oldUrl : publicUrl;
      const res = await candidates.updateOne(
        { _id: r.candidateId, [r.field]: r.newUrl },
        { $set: { [r.field]: restoredUrl } }
      );
      if (res.matchedCount === 0)
        console.log(
          `  NOTE ${r.candidateId} ${r.field} changed since the migration; left as is`
        );
    }
    await backup.deleteOne({
      _id: (r as unknown as { _id: mongoose.Types.ObjectId })._id,
    });
    console.log(
      `  restored ${r.candidateId ?? '(unreferenced)'} ${r.field ?? ''}: ${r.publicId}`
    );
  }

  // Files uploaded after the new code went live are login-only and have no
  // backup record. Make them public too, so the previous code can read them.
  const newFilter: Record<string, unknown> = {
    $or: FIELDS.flatMap(f =>
      (['authenticated', 'private'] as const).map(t => ({
        [f]: { $regex: prefixRegex(t) },
      }))
    ),
  };
  if (ONLY_CANDIDATE)
    newFilter._id = new mongoose.Types.ObjectId(ONLY_CANDIDATE);
  const newer = await candidates
    .find(newFilter, { projection: { resumeUrl: 1, portfolioFileUrl: 1 } })
    .toArray();
  for (const doc of newer) {
    for (const field of FIELDS) {
      const url = doc[field] as string | null;
      const fromType = (['authenticated', 'private'] as const).find(
        t => url && publicIdOf(url, t)
      );
      const publicId = fromType ? publicIdOf(url!, fromType) : null;
      if (!url || !fromType || !publicId) continue;
      if (!APPLY_UNDO) {
        console.log(
          `  would make public (uploaded after the change) ${doc._id} ${field}: ${publicId}`
        );
        continue;
      }
      const publicUrl = await moveFile(publicId, fromType, 'upload');
      await candidates.updateOne(
        { _id: doc._id, [field]: url },
        { $set: { [field]: publicUrl } }
      );
      console.log(
        `  made public (uploaded after the change) ${doc._id} ${field}: ${publicId}`
      );
    }
  }
  console.log(
    APPLY_UNDO ? 'Undo complete.' : 'Dry run of undo: nothing changed.'
  );
}

// --undo needs --confirm-db too before it changes anything.
const APPLY_UNDO = UNDO && !!CONFIRM_DB;

async function main() {
  if (!process.env.MONGODB_URI || !CLOUD)
    throw new Error('MONGODB_URI and CLOUDINARY_* must be set');
  await mongoose.connect(process.env.MONGODB_URI);
  const db = mongoose.connection.db!;
  console.log(`Database: ${db.databaseName}   Cloudinary cloud: ${CLOUD}`);
  console.log(
    `Mode: ${UNDO ? (APPLY_UNDO ? 'UNDO' : 'undo dry run') : APPLY ? 'APPLY' : 'dry run'}${ONLY_CANDIDATE ? `   candidate: ${ONLY_CANDIDATE}` : ''}`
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
