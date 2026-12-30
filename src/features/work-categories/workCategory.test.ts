import assert from 'node:assert/strict';
import { afterEach, describe, it, mock } from 'node:test';

// The modules under test read the settings on import; none of this is used.
for (const key of [
  'PORT', 'NODE_ENV', 'MONGODB_URI', 'JWT_ACCESS_SECRET', 'JWT_REFRESH_SECRET',
  'JWT_ACCESS_EXPIRES', 'JWT_REFRESH_EXPIRES', 'CLOUDINARY_CLOUD_NAME',
  'CLOUDINARY_API_KEY', 'CLOUDINARY_API_SECRET', 'RESEND_API_KEY',
  'RESEND_WEBHOOK_SECRET', 'ANTHROPIC_API_KEY', 'OPENAI_API_KEY',
  'ZOOM_ACCOUNT_ID', 'ZOOM_CLIENT_ID', 'ZOOM_CLIENT_SECRET', 'COMPANY_TIMEZONE',
  'COMPANY_EMAIL', 'COMPANY_NAME', 'ATS_FRONTEND_URL', 'CRM_FRONTEND_URL',
]) {
  process.env[key] ??= 'test';
}

/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-require-imports */
const mongoose = require('mongoose');
const activityLog = require('../activity-logs/activityLog.model').default;
const Assignment = require('../assignments/assignment.model').default;
const WorkEntry = require('../work-entries/workEntry.model').default;
const RoleType = require('./roleType.model').default;
const WorkCategory = require('./workCategory.model').default;
const { workCategorySchema } = require('./workCategory.routes');
const service = require('./workCategory.service');

const id = () => new mongoose.Types.ObjectId();
const biller = id();
const scribe = id();

interface Row {
  name: string;
  scope?: string;
  roleTypeIds?: unknown[];
}

/** Stands in for the collection; `rows` changes as the code writes to it. */
function withCategories(rows: Row[]) {
  const store = rows.map(r =>
    WorkCategory.hydrate({
      _id: id(),
      name: r.name,
      nameKey: r.name.toLowerCase(),
      scope: r.scope ?? (r.roleTypeIds ? 'roles' : 'all'),
      roleTypeIds: r.roleTypeIds ?? [],
    })
  );
  mock.method(activityLog, 'create', async () => ({}));
  mock.method(WorkCategory, 'find', async () => [...store]);
  mock.method(WorkCategory, 'findById', async (x: unknown) =>
    store.find(c => String(c._id) === String(x))
  );
  mock.method(WorkCategory, 'countDocuments', async (q?: any) =>
    q ? store.filter(c => q._id.$in.includes(String(c._id))).length : store.length
  );
  mock.method(WorkCategory, 'exists', async (q: any) =>
    store.find(
      c => c.nameKey === q.nameKey && String(c._id) !== String(q._id?.$ne)
    )
  );
  mock.method(WorkCategory, 'bulkWrite', async (ops: any[]) => {
    for (const { updateOne: u } of ops)
      store.push(
        WorkCategory.hydrate({
          _id: id(),
          ...u.filter,
          ...u.update.$setOnInsert,
        })
      );
  });
  for (const c of store) {
    mock.method(c, 'save', async () => c);
    mock.method(c, 'deleteOne', async () => store.splice(store.indexOf(c), 1));
  }
  return store;
}

afterEach(() => mock.restoreAll());

const names = (setup: object = {}): Promise<string[]> =>
  service.categoryNamesForSetup(setup);

describe('work categories of an assignment', () => {
  it('starts with the seven VAs already had, for everyone', async () => {
    withCategories([]);
    const list = await names();
    assert.equal(list.length, 7);
    assert.equal(list.at(-1), 'Other');
  });

  it('are the shared ones and those of its role type', async () => {
    withCategories([
      { name: 'Data Entry' },
      { name: 'Payment Posting', roleTypeIds: [biller] },
      { name: 'Pre-Charting', roleTypeIds: [scribe] },
      { name: 'Referrals', roleTypeIds: [biller, scribe] },
      { name: 'Appeals', scope: 'assignments' },
    ]);
    assert.deepEqual(await names({ roleTypeId: biller }), [
      'Data Entry',
      'Payment Posting',
      'Referrals',
    ]);
    // No role type set yet: the shared ones only.
    assert.deepEqual(await names({ roleTypeId: null }), ['Data Entry']);
  });

  it('can have some added and some hidden, for that one only', async () => {
    const [entry, posting, charting, appeals] = withCategories([
      { name: 'Data Entry' },
      { name: 'Payment Posting', roleTypeIds: [biller] },
      { name: 'Pre-Charting', roleTypeIds: [scribe] },
      { name: 'Appeals', scope: 'assignments' },
    ]);
    assert.deepEqual(
      await names({
        roleTypeId: biller,
        extraCategoryIds: [charting._id, appeals._id],
        hiddenCategoryIds: [entry._id, posting._id],
      }),
      ['Appeals', 'Pre-Charting']
    );
    assert.deepEqual(await names({ roleTypeId: biller }), [
      'Data Entry',
      'Payment Posting',
    ]);
  });

  it('are never empty, so a VA can always log work', async () => {
    const [entry] = withCategories([
      { name: 'Data Entry' },
      { name: 'Appeals', scope: 'assignments' },
    ]);
    assert.deepEqual(await names({ hiddenCategoryIds: [entry._id] }), [
      'Data Entry',
    ]);
  });

  it('are the only ones work can be logged under', async () => {
    withCategories([
      { name: 'Data Entry' },
      { name: 'Payment Posting', roleTypeIds: [biller] },
    ]);
    await service.assertCategoryForSetup('Payment Posting', {
      roleTypeId: biller,
    });
    await assert.rejects(
      service.assertCategoryForSetup('Payment Posting', { roleTypeId: scribe }),
      { code: 'WORK_CATEGORY_NOT_AVAILABLE' }
    );
  });

  it("are not shown to a VA for another VA's assignment", async () => {
    withCategories([{ name: 'Data Entry' }]);
    const mine = id();
    mock.method(Assignment, 'findById', () => ({
      select: async () => ({ candidateId: mine }),
    }));
    const ask = (candidateRef: unknown) =>
      service.categoryNamesForAssignment(String(id()), {
        roles: ['va'],
        candidateRef: String(candidateRef),
      });
    assert.deepEqual(await ask(mine), ['Data Entry']);
    await assert.rejects(ask(id()), { statusCode: 403 });
  });

  it('must exist when they are added to one', async () => {
    const [entry] = withCategories([{ name: 'Data Entry' }]);
    const known = String(entry._id);
    await service.assertSetupExists({ extraCategoryIds: [known] });
    await assert.rejects(
      service.assertSetupExists({ hiddenCategoryIds: [known, String(id())] }),
      { code: 'WORK_CATEGORY_NOT_FOUND' }
    );
  });
});

describe('managing work categories', () => {
  const everyone = (name: string) => ({ name, scope: 'all', roleTypeIds: [] });

  it('needs a role type when it is for some of them', () => {
    const ok = (b: object) =>
      workCategorySchema.safeParse({ name: 'Appeals', ...b }).success;
    assert.equal(ok({ scope: 'all' }), true);
    assert.equal(ok({ scope: 'assignments' }), true);
    assert.equal(ok({ scope: 'roles' }), false);
    assert.equal(ok({ scope: 'roles', roleTypeIds: [String(biller)] }), true);
  });

  it('refuses a name that is already used', async () => {
    withCategories([{ name: 'Research' }]);
    await assert.rejects(
      service.createWorkCategory(everyone(' research '), 'u1'),
      { code: 'WORK_CATEGORY_EXISTS' }
    );
  });

  it('forgets the role types when it is no longer for them', async () => {
    const [posting] = withCategories([
      { name: 'Payment Posting', roleTypeIds: [biller] },
    ]);
    await service.updateWorkCategory(
      String(posting._id),
      { name: 'Payment Posting', scope: 'all', roleTypeIds: [String(biller)] },
      String(id())
    );
    assert.equal(posting.scope, 'all');
    assert.equal(posting.roleTypeIds.length, 0);
  });

  it('renames it on work already logged, only when the name changed', async () => {
    const [research] = withCategories([{ name: 'Research' }]);
    const update = mock.method(WorkEntry, 'updateMany', async () => ({}));
    const rid = String(research._id);
    await service.updateWorkCategory(rid, everyone('Research'), String(id()));
    assert.equal(update.mock.callCount(), 0);
    await service.updateWorkCategory(rid, everyone('Web Research'), String(id()));
    assert.deepEqual((update.mock.calls[0] as any).arguments.slice(0, 2), [
      { taskCategory: 'Research' },
      { $set: { taskCategory: 'Web Research' } },
    ]);
  });

  it('removes one everywhere, but never the last', async () => {
    const store = withCategories([{ name: 'Research' }, { name: 'Other' }]);
    const clean = mock.method(Assignment, 'updateMany', async () => ({}));
    const [a, b] = store.map(c => String(c._id));
    await service.deleteWorkCategory(a, String(id()));
    assert.equal(store.length, 1);
    assert.equal(clean.mock.callCount(), 1);
    await assert.rejects(service.deleteWorkCategory(b, String(id())), {
      code: 'WORK_CATEGORY_LAST',
    });
  });
});

describe('managing role types', () => {
  const type = (name: string) =>
    RoleType.hydrate({ _id: id(), name, nameKey: name.toLowerCase() });

  it('refuses a name that is already used', async () => {
    mock.method(RoleType, 'find', async () => [type('Virtual Bookkeeper')]);
    mock.method(RoleType, 'exists', async (q: any) =>
      q.nameKey === 'virtual bookkeeper' ? { _id: id() } : null
    );
    await assert.rejects(service.saveRoleType(' virtual  Bookkeeper', 'u1'), {
      code: 'ROLE_TYPE_EXISTS',
    });
  });

  it('keeps one that an open assignment has', async () => {
    const bookkeeper = type('Virtual Bookkeeper');
    const gone = mock.method(bookkeeper, 'deleteOne', async () => ({}));
    mock.method(activityLog, 'create', async () => ({}));
    mock.method(RoleType, 'findById', async () => bookkeeper);
    mock.method(Assignment, 'updateMany', async () => ({}));
    mock.method(WorkCategory, 'updateMany', async () => ({}));
    let open = 3;
    mock.method(Assignment, 'countDocuments', async () => open);
    const remove = () =>
      service.deleteRoleType(String(bookkeeper._id), String(id()));
    await assert.rejects(remove(), { code: 'ROLE_TYPE_IN_USE' });
    open = 0;
    await remove();
    assert.equal(gone.mock.callCount(), 1);
  });
});
