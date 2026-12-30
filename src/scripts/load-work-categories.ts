/**
 * Loads the work categories by role type from a JSON file, and gives each open
 * assignment its role type and extra categories. Sends no email.
 *
 * File: { shared: string[], roleTypes: { name, categories: string[] }[],
 *         assignments: { va, client, roleType, extra: string[] }[] }
 *
 * - Categories that no role type has are made "Chosen assignments only".
 * - The seven starting categories that are not in the file are removed. Work
 *   already logged under them keeps the name. Any other category that is not in
 *   the file was added by hand: it is left alone and listed.
 * - An assignment is matched by the VA's name, and by the client as well when
 *   the VA has several. One that cannot be matched for sure is left alone and
 *   listed.
 *
 * Running it again sets the file's values again, so it also undoes role types
 * and extra categories that were changed by hand since.
 *
 * Usage:
 *   ts-node --transpile-only src/scripts/load-work-categories.ts <file>            # list only
 *   ts-node --transpile-only src/scripts/load-work-categories.ts <file> --execute  # save
 *
 * --execute first writes everything it can change to
 * work-categories-before-<time>.json.
 */
import fs from 'fs';
import mongoose from 'mongoose';
import { env } from '../config/env';
import Assignment from '../features/assignments/assignment.model';
import Candidate from '../features/candidates/candidate.model';
import Client from '../features/clients/client.model';
import RoleType from '../features/work-categories/roleType.model';
import WorkCategory from '../features/work-categories/workCategory.model';
import {
  DEFAULT_CATEGORIES,
  nameKey,
} from '../features/work-categories/workCategory.service';
import WorkEntry from '../features/work-entries/workEntry.model';
import { matchAssignments, type Plan } from './workCategoryMatch';

const EXECUTE = process.argv.includes('--execute');
const FILE = process.argv.slice(2).find(a => !a.startsWith('--'));

async function main(): Promise<void> {
  if (!FILE) throw new Error('Give the path of the JSON file');
  const plan = JSON.parse(fs.readFileSync(FILE, 'utf8')) as Plan;
  await mongoose.connect(env.MONGODB_URI);

  const [categories, roleTypes, assignments] = await Promise.all([
    WorkCategory.find(),
    RoleType.find(),
    Assignment.find({ status: { $in: ['active', 'on_hold'] } }),
  ]);
  const [vas, clients] = await Promise.all([
    Candidate.find({ _id: { $in: assignments.map(a => a.candidateId) } }).select(
      'firstName lastName'
    ),
    Client.find({ _id: { $in: assignments.map(a => a.clientId) } }).select(
      'companyName contacts'
    ),
  ]);

  const { matched, unmatched, leftOver } = matchAssignments(
    plan.assignments,
    assignments.map(a => {
      const va = vas.find(v => String(v._id) === String(a.candidateId));
      const client = clients.find(c => String(c._id) === String(a.clientId));
      return {
        id: String(a._id),
        va: `${va?.firstName ?? ''} ${va?.lastName ?? ''}`.trim(),
        client: client?.companyName ?? '',
        contacts: (client?.contacts ?? []).map(c => c.name ?? ''),
      };
    })
  );

  const wanted = new Map<string, { name: string; roles: string[]; shared: boolean }>();
  const want = (name: string) => {
    const key = nameKey(name);
    if (!wanted.has(key)) wanted.set(key, { name, roles: [], shared: false });
    return wanted.get(key)!;
  };
  for (const name of plan.shared) want(name).shared = true;
  for (const role of plan.roleTypes)
    for (const name of role.categories) want(name).roles.push(role.name);
  for (const a of plan.assignments) a.extra.forEach(want);

  const starting = new Set(DEFAULT_CATEGORIES.map(nameKey));
  const notInFile = categories.filter(c => !wanted.has(c.nameKey));
  const toRemove = notInFile.filter(c => starting.has(c.nameKey));
  const byHand = notInFile.filter(c => !starting.has(c.nameKey));

  console.log(`\nRole types in the file: ${plan.roleTypes.length}`);
  const scopes = [...wanted.values()];
  console.log(
    `Categories in the file: ${scopes.length} ` +
      `(${scopes.filter(c => c.shared).length} for every role, ` +
      `${scopes.filter(c => !c.shared && c.roles.length).length} by role type, ` +
      `${scopes.filter(c => !c.shared && !c.roles.length).length} for chosen assignments only)`
  );
  for (const c of toRemove) {
    const used = await WorkEntry.countDocuments({ taskCategory: c.name });
    console.log(`REMOVE  "${c.name}" (${used} work entries keep the name)`);
  }
  for (const c of byHand) console.log(`KEEP    "${c.name}": added by hand, please check`);

  console.log(`\nAssignments matched: ${matched.length} of ${plan.assignments.length}`);
  for (const { row, target } of matched) {
    console.log(
      `SET     ${target.va} at ${target.client}  <-  ${row.va} / ${row.client}: ${row.roleType}` +
        (row.extra.length ? ` + ${row.extra.join(', ')}` : '')
    );
  }
  for (const row of unmatched)
    console.log(`NO MATCH in the CRM: ${row.va} / ${row.client} (${row.reason})`);
  for (const target of leftOver)
    console.log(`NOT IN THE FILE: ${target.va} at ${target.client}`);

  if (!EXECUTE) {
    console.log('\nNothing was changed. Add --execute to save.');
    return;
  }

  const backup = `work-categories-before-${Date.now()}.json`;
  fs.writeFileSync(
    backup,
    JSON.stringify(
      {
        // As stored, so nothing an older version kept is lost.
        categories: await WorkCategory.collection.find().toArray(),
        roleTypes,
        assignments: assignments.map(a => ({
          _id: a._id,
          roleTypeId: a.roleTypeId,
          extraCategoryIds: a.extraCategoryIds,
          hiddenCategoryIds: a.hiddenCategoryIds,
        })),
      },
      null,
      2
    )
  );
  console.log(`\nBefore-state saved to ${backup}`);

  const roleIds = new Map<string, mongoose.Types.ObjectId>();
  for (const { name } of plan.roleTypes) {
    const saved = await RoleType.findOneAndUpdate(
      { nameKey: nameKey(name) },
      { $set: { name } },
      { upsert: true, new: true }
    );
    roleIds.set(name, saved._id as mongoose.Types.ObjectId);
  }
  const categoryIds = new Map<string, mongoose.Types.ObjectId>();
  for (const [key, c] of wanted) {
    const saved = await WorkCategory.findOneAndUpdate(
      { nameKey: key },
      {
        $set: {
          name: c.name,
          scope: c.shared ? 'all' : c.roles.length ? 'roles' : 'assignments',
          roleTypeIds: c.shared ? [] : c.roles.map(r => roleIds.get(r)!),
        },
      },
      { upsert: true, new: true }
    );
    categoryIds.set(key, saved._id as mongoose.Types.ObjectId);
  }
  for (const { row, target } of matched) {
    await Assignment.updateOne(
      { _id: target.id },
      {
        $set: {
          roleTypeId: roleIds.get(row.roleType)!,
          extraCategoryIds: row.extra.map(e => categoryIds.get(nameKey(e))!),
        },
      }
    );
  }
  await WorkCategory.deleteMany({ _id: { $in: toRemove.map(c => c._id) } });
  console.log('Saved.');
}

main()
  .catch(err => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => mongoose.disconnect());
