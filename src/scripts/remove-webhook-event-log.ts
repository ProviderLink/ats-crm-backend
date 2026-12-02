/**
 * Undo for the "ignore replayed email webhooks" change: drops the
 * `processedwebhookevents` collection.
 *
 * That change adds one small collection. Each row is the id of a Resend webhook
 * event already handled, plus its type and when it arrived. MongoDB deletes
 * each row by itself after 7 days, so the collection never grows past about a
 * week of events. No existing collection or record is changed.
 *
 * You only need this after rolling the code back, and even then it is
 * optional: the old code never reads the collection. Do NOT run it while the
 * new code is live: for a few minutes after, a captured webhook could be
 * replayed and counted again.
 *
 * Usage (dry run is the default and changes nothing):
 *   pnpm undo:webhook-event-log                              # dry run: counts rows
 *   pnpm undo:webhook-event-log --apply --confirm-db=<name>  # drop the collection
 *
 * `--confirm-db` must match the database name the script connects to, so it
 * cannot run against a database by accident. Safe to run again.
 */
import dotenv from 'dotenv';
import mongoose from 'mongoose';

export const COLLECTION = 'processedwebhookevents';

interface Db {
  listCollections(filter: object): { toArray(): Promise<unknown[]> };
  collection(name: string): {
    countDocuments(): Promise<number>;
    drop(): Promise<unknown>;
  };
}

/** Count (dry run) or drop the collection. */
export async function removeWebhookEventLog(
  db: Db,
  apply: boolean
): Promise<{ exists: boolean; rows: number; dropped: boolean }> {
  const exists =
    (await db.listCollections({ name: COLLECTION }).toArray()).length > 0;
  if (!exists) return { exists, rows: 0, dropped: false };
  const rows = await db.collection(COLLECTION).countDocuments();
  if (!apply) return { exists, rows, dropped: false };
  await db.collection(COLLECTION).drop();
  return { exists, rows, dropped: true };
}

async function main() {
  dotenv.config();
  const args = process.argv.slice(2);
  const apply = args.includes('--apply');
  const confirmDb = args
    .find(a => a.startsWith('--confirm-db='))
    ?.split('=')[1];

  if (!process.env.MONGODB_URI) throw new Error('MONGODB_URI must be set');
  await mongoose.connect(process.env.MONGODB_URI);
  const db = mongoose.connection.db!;
  console.log(`Database: ${db.databaseName}`);
  console.log(`Mode: ${apply ? 'APPLY' : 'dry run'}`);
  if (apply && confirmDb !== db.databaseName) {
    throw new Error(
      `--apply needs --confirm-db=${db.databaseName}. Nothing was changed.`
    );
  }

  const { exists, rows, dropped } = await removeWebhookEventLog(
    db as unknown as Db,
    apply
  );
  if (!exists) console.log(`No ${COLLECTION} collection. Nothing to do.`);
  else if (dropped) console.log(`Dropped ${COLLECTION} (${rows} row(s)).`);
  else
    console.log(
      `${COLLECTION} has ${rows} row(s). Dry run: nothing changed. Add --apply --confirm-db=<name> to drop it.`
    );
}

if (require.main === module) {
  main()
    .catch(e => {
      console.error('Failed:', e?.message ?? e);
      process.exitCode = 1;
    })
    .finally(() => mongoose.disconnect());
}
