/**
 * Undo for the "end sessions on logout" change: removes the `tokenVersion`
 * field from every user.
 *
 * That change adds one number, `tokenVersion`, to user records the first time
 * a user logs out, changes password, or has their role, permissions or account
 * status changed. Nothing else in the database changes, and no data is moved.
 *
 * You only need this after rolling the code back, and even then it is
 * optional: the old code ignores the field. Do NOT run it while the new code is
 * live: every user's number would drop back to 0, which brings back to life
 * any access token that was ended earlier but has not expired yet.
 *
 * Usage (dry run is the default and changes nothing):
 *   pnpm undo:token-version                              # dry run: counts users
 *   pnpm undo:token-version --apply --confirm-db=<name>  # remove the field
 *
 * `--confirm-db` must match the database name the script connects to, so it
 * cannot run against a database by accident. Safe to run again.
 */
import dotenv from 'dotenv';
import mongoose from 'mongoose';

const FILTER = { tokenVersion: { $exists: true } };

interface UsersCollection {
  countDocuments(filter: object): Promise<number>;
  updateMany(
    filter: object,
    update: object
  ): Promise<{ modifiedCount: number }>;
}

/** Count (dry run) or remove the field. Returns how many users had it. */
export async function removeTokenVersion(
  users: UsersCollection,
  apply: boolean
): Promise<{ found: number; changed: number }> {
  const found = await users.countDocuments(FILTER);
  if (!apply || found === 0) return { found, changed: 0 };
  const res = await users.updateMany(FILTER, { $unset: { tokenVersion: '' } });
  return { found, changed: res.modifiedCount };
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

  const { found, changed } = await removeTokenVersion(
    db.collection('users') as unknown as UsersCollection,
    apply
  );
  console.log(`Users with tokenVersion: ${found}`);
  console.log(
    apply
      ? `Removed it from ${changed} user(s).`
      : 'Dry run: nothing changed. Add --apply --confirm-db=<name> to remove it.'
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
