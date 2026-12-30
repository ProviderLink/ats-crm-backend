import mongoose from 'mongoose';
import AppError from '../../shared/utils/AppError';
import { assertOwnsCandidate, type CrmActor } from '../../shared/utils/crmScope';
import { createLog } from '../activity-logs/activityLog.service';
import Assignment from '../assignments/assignment.model';
import WorkEntry from '../work-entries/workEntry.model';
import RoleType, { type IRoleTypeDocument } from './roleType.model';
import WorkCategory, {
  type CategoryScope,
  type IWorkCategoryDocument,
} from './workCategory.model';

/** What every VA had before categories could be managed. */
export const DEFAULT_CATEGORIES = [
  'Administrative',
  'Clinical Coordination',
  'Data Entry',
  'Communication',
  'Research',
  'Scheduling',
  'Other',
];

/** The role types to start with, as named in the account management tracker. */
const DEFAULT_ROLE_TYPES = [
  'Virtual Medical Admin',
  'Virtual Insurance Benefits Verification Specialist',
  'Virtual Medical Biller',
  'Virtual Medical Scribe',
  'Virtual Graphic Designer',
  'Virtual Bookkeeper',
];

export interface WorkCategoryInput {
  name: string;
  scope: CategoryScope;
  roleTypeIds: string[];
}

export interface WorkCategoryView extends WorkCategoryInput {
  _id: string;
}

export interface RoleTypeView {
  _id: string;
  name: string;
  /** Open assignments with this role type. */
  assignments: number;
}

/** What decides the categories of an assignment. */
export interface CategorySetup {
  roleTypeId?: unknown;
  /** Added for this assignment only. */
  extraCategoryIds?: unknown[];
  /** Hidden for this assignment only. */
  hiddenCategoryIds?: unknown[];
}

const OPEN = { status: { $in: ['active', 'on_hold'] } };

const cleanName = (name: string) => name.trim().replace(/\s+/g, ' ');
export const nameKey = (name: string) => cleanName(name).toLowerCase();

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
          update: { $setOnInsert: { name, scope: 'all' } },
          upsert: true,
        },
      })),
      { ordered: false }
    );
    found = await WorkCategory.find();
  }
  return found.sort(byName);
}

/** All role types. The first call ever fills in the starting ones. */
async function allRoleTypes(): Promise<IRoleTypeDocument[]> {
  let found = await RoleType.find();
  if (found.length === 0) {
    await RoleType.bulkWrite(
      DEFAULT_ROLE_TYPES.map(name => ({
        updateOne: {
          filter: { nameKey: nameKey(name) },
          update: { $setOnInsert: { name } },
          upsert: true,
        },
      })),
      { ordered: false }
    );
    found = await RoleType.find();
  }
  return found.sort(byName);
}

/** The categories and the role types, for the admin screens. */
export async function listWorkCategories(): Promise<{
  categories: WorkCategoryView[];
  roleTypes: RoleTypeView[];
}> {
  const [categories, roleTypes, open] = await Promise.all([
    allCategories(),
    allRoleTypes(),
    Assignment.find(OPEN).select('roleTypeId'),
  ]);
  return {
    categories: categories.map(toView),
    roleTypes: roleTypes.map(r => ({
      _id: String(r._id),
      name: r.name,
      assignments: open.filter(a => String(a.roleTypeId) === String(r._id))
        .length,
    })),
  };
}

/**
 * The category names of an assignment: the shared ones and those of its role
 * type, plus the ones added and minus the ones hidden for it. A VA is never
 * left without any, so they can always log work.
 */
export async function categoryNamesForSetup(
  setup: CategorySetup
): Promise<string[]> {
  const categories = await allCategories();
  const added = new Set((setup.extraCategoryIds ?? []).map(String));
  const hidden = new Set((setup.hiddenCategoryIds ?? []).map(String));
  const roleType = setup.roleTypeId ? String(setup.roleTypeId) : null;

  const visible = categories.filter(c => {
    const id = String(c._id);
    if (hidden.has(id)) return false;
    if (added.has(id) || c.scope === 'all') return true;
    return c.scope === 'roles' && c.roleTypeIds.some(r => String(r) === roleType);
  });
  const shared = categories.filter(c => c.scope === 'all');
  const names = [visible, shared, categories].find(list => list.length > 0);
  return (names ?? []).map(c => c.name);
}

/** The categories for one of the caller's own assignments. */
export async function categoryNamesForAssignment(
  assignmentId: string,
  actor: CrmActor
): Promise<string[]> {
  const assignment = await Assignment.findById(assignmentId).select(
    'candidateId roleTypeId extraCategoryIds hiddenCategoryIds'
  );
  if (!assignment)
    throw new AppError(404, 'ASSIGNMENT_NOT_FOUND', 'Assignment not found');
  assertOwnsCandidate(actor, assignment.candidateId);
  return categoryNamesForSetup(assignment);
}

/** Refuses work logged under a category the assignment does not have. */
export async function assertCategoryForSetup(
  category: string,
  setup: CategorySetup
): Promise<void> {
  if ((await categoryNamesForSetup(setup)).includes(category)) return;
  throw new AppError(
    400,
    'WORK_CATEGORY_NOT_AVAILABLE',
    `"${category}" is not available for this role. Refresh the page and pick another category.`
  );
}

/** Refuses role types and categories that are not there (any more). */
export async function assertSetupExists(setup: CategorySetup): Promise<void> {
  if (setup.roleTypeId) await findRoleType(String(setup.roleTypeId));
  const ids = [
    ...new Set(
      [
        ...(setup.extraCategoryIds ?? []),
        ...(setup.hiddenCategoryIds ?? []),
      ].map(String)
    ),
  ];
  if (ids.length === 0) return;
  if ((await WorkCategory.countDocuments({ _id: { $in: ids } })) < ids.length) {
    throw new AppError(
      400,
      'WORK_CATEGORY_NOT_FOUND',
      'A category was removed in the meantime. Refresh the page and try again.'
    );
  }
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
  scope: c.scope,
  roleTypeIds: c.roleTypeIds.map(String),
});

/** The role types of a category; only kept while they decide who sees it. */
async function checkedRoleTypes(
  input: WorkCategoryInput
): Promise<mongoose.Types.ObjectId[]> {
  if (input.scope !== 'roles') return [];
  const ids = [...new Set(input.roleTypeIds)];
  if ((await RoleType.countDocuments({ _id: { $in: ids } })) < ids.length) {
    throw new AppError(
      400,
      'ROLE_TYPE_NOT_FOUND',
      'A role type was removed in the meantime. Refresh the page and try again.'
    );
  }
  return ids.map(id => new mongoose.Types.ObjectId(id));
}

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
    scope: input.scope,
    roleTypeIds: await checkedRoleTypes(input),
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
  category.scope = input.scope;
  category.roleTypeIds = await checkedRoleTypes(input);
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
  await Assignment.updateMany(
    { $or: [{ extraCategoryIds: id }, { hiddenCategoryIds: id }] },
    { $pull: { extraCategoryIds: id, hiddenCategoryIds: id } },
    { timestamps: false }
  );
  log('deleted', id, { name: category.name }, deletedBy);
}

async function findRoleType(id: string): Promise<IRoleTypeDocument> {
  const roleType = await RoleType.findById(id);
  if (!roleType)
    throw new AppError(404, 'ROLE_TYPE_NOT_FOUND', 'Role type not found');
  return roleType;
}

/** Adds a role type, or renames the one with this id. */
export async function saveRoleType(
  name: string,
  savedBy: string,
  id?: string
): Promise<{ _id: string; name: string }> {
  // The starting ones first, or adding one would stop them being filled in.
  await allRoleTypes();
  const taken = await RoleType.exists({
    nameKey: nameKey(name),
    ...(id && { _id: { $ne: id } }),
  });
  if (taken) {
    throw new AppError(
      409,
      'ROLE_TYPE_EXISTS',
      `There is already a role type called "${cleanName(name)}"`
    );
  }
  const values = { name: cleanName(name), nameKey: nameKey(name) };
  let roleType: IRoleTypeDocument;
  if (id) {
    roleType = await findRoleType(id);
    roleType.set(values);
    await roleType.save();
  } else {
    roleType = await RoleType.create(values);
  }
  log(
    id ? 'updated' : 'created',
    String(roleType._id),
    { setting: 'role_type', name: roleType.name },
    savedBy
  );
  return { _id: String(roleType._id), name: roleType.name };
}

/** Not while an open assignment has it: its VA would lose those categories. */
export async function deleteRoleType(
  id: string,
  deletedBy: string
): Promise<void> {
  const roleType = await findRoleType(id);
  const used = await Assignment.countDocuments({ ...OPEN, roleTypeId: id });
  if (used > 0) {
    throw new AppError(
      409,
      'ROLE_TYPE_IN_USE',
      `${used} open ${used === 1 ? 'assignment has' : 'assignments have'} this role type. Give them another one first.`
    );
  }
  await roleType.deleteOne();
  await Assignment.updateMany(
    { roleTypeId: id },
    { $set: { roleTypeId: null } },
    { timestamps: false }
  );
  await WorkCategory.updateMany({ roleTypeIds: id }, { $pull: { roleTypeIds: id } });
  // Left without a role type, a category can only be added per assignment.
  await WorkCategory.updateMany(
    { scope: 'roles', roleTypeIds: { $size: 0 } },
    { $set: { scope: 'assignments' } }
  );
  log(
    'deleted',
    id,
    { setting: 'role_type', name: roleType.name },
    deletedBy
  );
}
