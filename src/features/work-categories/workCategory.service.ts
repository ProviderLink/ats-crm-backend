import AppError from '../../shared/utils/AppError';
import { assertOwnsCandidate, type CrmActor } from '../../shared/utils/crmScope';
import { createLog } from '../activity-logs/activityLog.service';
import Assignment from '../assignments/assignment.model';
import Client from '../clients/client.model';
import Job from '../jobs/job.model';
import WorkEntry from '../work-entries/workEntry.model';
import WorkCategory, { type IWorkCategoryDocument } from './workCategory.model';

/** What every VA had before categories could be managed. */
const DEFAULT_CATEGORIES = [
  'Administrative',
  'Clinical Coordination',
  'Data Entry',
  'Communication',
  'Research',
  'Scheduling',
  'Other',
];

export interface WorkCategoryInput {
  name: string;
  roles: string[];
}

export interface WorkCategoryView extends WorkCategoryInput {
  _id: string;
}

const cleanName = (name: string) => name.trim().replace(/\s+/g, ' ');
const nameKey = (name: string) => cleanName(name).toLowerCase();

/**
 * A job role as compared: roles are typed as job titles, so the same one comes
 * with different case, dashes and spacing.
 */
export const roleKey = (role: string): string =>
  role
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();

/** By name, with the catch-all at the end. */
const byName = (a: { name: string }, b: { name: string }) =>
  Number(a.name === 'Other') - Number(b.name === 'Other') ||
  a.name.localeCompare(b.name);

/** All categories. The first call ever fills in the ones VAs already use. */
async function allCategories(): Promise<IWorkCategoryDocument[]> {
  let found = await WorkCategory.find();
  if (found.length === 0) {
    // Upserts, so two first calls at once cannot add them twice.
    await WorkCategory.bulkWrite(
      DEFAULT_CATEGORIES.map(name => ({
        updateOne: {
          filter: { nameKey: nameKey(name) },
          update: { $setOnInsert: { name, roles: [] } },
          upsert: true,
        },
      })),
      { ordered: false }
    );
    found = await WorkCategory.find();
  }
  return found.sort(byName);
}

/** One spelling per role, the first one given, in order of name. */
function uniqueRoles(roles: string[]): Map<string, string> {
  const byKey = new Map<string, string>();
  for (const role of roles) {
    const key = roleKey(role);
    if (key && !byKey.has(key)) byKey.set(key, cleanName(role));
  }
  return new Map([...byKey].sort((a, b) => a[1].localeCompare(b[1])));
}

/** A role, and a client that has it. */
interface RoleAtClient {
  role: string;
  clientId: unknown;
}

/** The names of the clients that have each role, by `roleKey`. */
async function clientNamesByRole(
  uses: RoleAtClient[]
): Promise<Map<string, string[]>> {
  const clients = await Client.find({
    _id: { $in: [...new Set(uses.map(u => String(u.clientId)))] },
  }).select('companyName');
  const nameOf = new Map(clients.map(c => [String(c._id), c.companyName]));
  const byRole = new Map<string, Set<string>>();
  for (const { role, clientId } of uses) {
    const name = nameOf.get(String(clientId));
    if (!name) continue;
    const key = roleKey(role);
    byRole.set(key, (byRole.get(key) ?? new Set()).add(name));
  }
  return new Map(
    [...byRole].map(([key, names]) => [
      key,
      [...names].sort((a, b) => a.localeCompare(b)),
    ])
  );
}

/**
 * The categories, and the roles they can be limited to: those of open
 * assignments and open jobs, plus any already chosen. `roleClients` has the
 * clients of each listed role, so similar job titles can be told apart.
 */
export async function listWorkCategories(): Promise<{
  categories: WorkCategoryView[];
  roles: string[];
  roleClients: Record<string, string[]>;
}> {
  const [categories, assigned, hiring] = await Promise.all([
    allCategories(),
    Assignment.find({ status: { $in: ['active', 'on_hold'] } }).select(
      'serviceType clientId'
    ),
    Job.find({ status: 'open' }).select('title clientId'),
  ]);
  const uses: RoleAtClient[] = [
    ...assigned.map(a => ({ role: a.serviceType, clientId: a.clientId })),
    // Cut as the assignment's role is when someone is hired on the job.
    ...hiring.map(j => ({
      role: j.title.trim().slice(0, 100),
      clientId: j.clientId,
    })),
  ];
  const roles = uniqueRoles([
    ...uses.map(u => u.role),
    ...categories.flatMap(c => c.roles),
  ]);
  const clientNames = await clientNamesByRole(uses);
  return {
    categories: categories.map(c => ({
      _id: String(c._id),
      name: c.name,
      roles: c.roles.map(r => roles.get(roleKey(r)) ?? r),
    })),
    roles: [...roles.values()],
    roleClients: Object.fromEntries(
      [...roles].map(([key, role]) => [role, clientNames.get(key) ?? []])
    ),
  };
}

/**
 * The category names a role may log work under. A role that nothing has been
 * set up for gets all of them, so a VA is never left unable to log work.
 */
export async function categoryNamesForRole(role: string): Promise<string[]> {
  const categories = await allCategories();
  const key = roleKey(role);
  const allowed = categories.filter(
    c => c.roles.length === 0 || c.roles.some(r => roleKey(r) === key)
  );
  return (allowed.length > 0 ? allowed : categories).map(c => c.name);
}

/** The categories for one of the caller's own assignments. */
export async function categoryNamesForAssignment(
  assignmentId: string,
  actor: CrmActor
): Promise<string[]> {
  const assignment = await Assignment.findById(assignmentId).select(
    'candidateId serviceType'
  );
  if (!assignment)
    throw new AppError(404, 'ASSIGNMENT_NOT_FOUND', 'Assignment not found');
  assertOwnsCandidate(actor, assignment.candidateId);
  return categoryNamesForRole(assignment.serviceType);
}

/** Refuses work logged under a category the role does not have. */
export async function assertCategoryForRole(
  category: string,
  role: string
): Promise<void> {
  if ((await categoryNamesForRole(role)).includes(category)) return;
  throw new AppError(
    400,
    'WORK_CATEGORY_NOT_AVAILABLE',
    `"${category}" is not available for this role. Refresh the page and pick another category.`
  );
}

async function assertNameFree(name: string, exceptId?: string): Promise<void> {
  const taken = await WorkCategory.exists({
    nameKey: nameKey(name),
    ...(exceptId && { _id: { $ne: exceptId } }),
  });
  if (taken) {
    throw new AppError(
      409,
      'WORK_CATEGORY_EXISTS',
      `There is already a category called "${cleanName(name)}"`
    );
  }
}

async function findCategory(id: string): Promise<IWorkCategoryDocument> {
  const category = await WorkCategory.findById(id);
  if (!category)
    throw new AppError(404, 'WORK_CATEGORY_NOT_FOUND', 'Category not found');
  return category;
}

const log = (
  action: 'created' | 'updated' | 'deleted',
  id: string,
  metadata: Record<string, unknown>,
  performedBy: string
) =>
  createLog({
    action,
    resourceType: 'settings',
    resourceId: id,
    metadata: { setting: 'work_category', ...metadata },
    performedBy,
  });

const toView = (c: IWorkCategoryDocument): WorkCategoryView => ({
  _id: String(c._id),
  name: c.name,
  roles: [...c.roles],
});

export async function createWorkCategory(
  input: WorkCategoryInput,
  createdBy: string
): Promise<WorkCategoryView> {
  // The starting ones first, or adding one would stop them being filled in.
  await allCategories();
  await assertNameFree(input.name);
  const category = await WorkCategory.create({
    name: cleanName(input.name),
    nameKey: nameKey(input.name),
    roles: [...uniqueRoles(input.roles).values()],
  });
  log('created', String(category._id), { name: category.name }, createdBy);
  return toView(category);
}

/** A new name also replaces the old one on work already logged under it. */
export async function updateWorkCategory(
  id: string,
  input: WorkCategoryInput,
  updatedBy: string
): Promise<WorkCategoryView> {
  const category = await findCategory(id);
  await assertNameFree(input.name, id);
  const oldName = category.name;
  category.name = cleanName(input.name);
  category.nameKey = nameKey(input.name);
  category.roles = [...uniqueRoles(input.roles).values()];
  await category.save();

  if (category.name !== oldName) {
    await WorkEntry.updateMany(
      { taskCategory: oldName },
      { $set: { taskCategory: category.name } },
      { timestamps: false }
    );
  }
  log(
    'updated',
    id,
    { name: category.name, ...(category.name !== oldName && { oldName }) },
    updatedBy
  );
  return toView(category);
}

/** Work already logged under it keeps the name. */
export async function deleteWorkCategory(
  id: string,
  deletedBy: string
): Promise<void> {
  const category = await findCategory(id);
  if ((await WorkCategory.countDocuments()) <= 1) {
    throw new AppError(
      409,
      'WORK_CATEGORY_LAST',
      'Keep at least one category, or VAs cannot log work'
    );
  }
  await category.deleteOne();
  log('deleted', id, { name: category.name }, deletedBy);
}
