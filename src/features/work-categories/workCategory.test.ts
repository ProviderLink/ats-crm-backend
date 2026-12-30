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
const Client = require('../clients/client.model').default;
const Job = require('../jobs/job.model').default;
const WorkEntry = require('../work-entries/workEntry.model').default;
const WorkCategory = require('./workCategory.model').default;
const service = require('./workCategory.service');

const id = () => new mongoose.Types.ObjectId();
const VERIFIER = 'Virtual Medical Assistant - Insurance Verification Specialist';

/** Stands in for the collection; `rows` changes as the code writes to it. */
function withCategories(rows: { name: string; roles?: string[] }[]) {
  const store = rows.map(r =>
    WorkCategory.hydrate({
      _id: id(),
      name: r.name,
      nameKey: r.name.toLowerCase(),
      roles: r.roles ?? [],
    })
  );
  mock.method(activityLog, 'create', async () => ({}));
  mock.method(WorkCategory, 'find', async () => [...store]);
  mock.method(WorkCategory, 'findById', async (x: unknown) =>
    store.find(c => String(c._id) === String(x))
  );
  mock.method(WorkCategory, 'countDocuments', async () => store.length);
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

describe('work categories per role', () => {
  it('starts with the seven VAs already had, for every role', async () => {
    withCategories([]);
    const names = await service.categoryNamesForRole('Anything');
    assert.equal(names.length, 7);
    assert.equal(names.at(-1), 'Other');
  });

  it('gives a role its own categories and the ones for every role', async () => {
    withCategories([
      { name: 'Data Entry' },
      { name: 'Research', roles: ['Virtual Graphic Designer'] },
      { name: 'Verification', roles: [VERIFIER] },
    ]);
    // Same role, typed with other case, dash and spacing.
    assert.deepEqual(
      await service.categoryNamesForRole(
        'virtual medical assistant–Insurance  Verification Specialist '
      ),
      ['Data Entry', 'Verification']
    );
  });

  it('gives all of them to a role nothing is set up for', async () => {
    withCategories([{ name: 'Research', roles: ['Virtual Graphic Designer'] }]);
    assert.deepEqual(await service.categoryNamesForRole(VERIFIER), ['Research']);
  });

  it('refuses work under a category the role does not have', async () => {
    withCategories([
      { name: 'Data Entry' },
      { name: 'Research', roles: ['Virtual Graphic Designer'] },
    ]);
    await service.assertCategoryForRole('Data Entry', VERIFIER);
    await assert.rejects(service.assertCategoryForRole('Research', VERIFIER), {
      code: 'WORK_CATEGORY_NOT_AVAILABLE',
    });
  });

  it("does not show a VA another VA's assignment", async () => {
    withCategories([{ name: 'Data Entry' }]);
    const mine = id();
    mock.method(Assignment, 'findById', () => ({
      select: async () => ({ candidateId: mine, serviceType: VERIFIER }),
    }));
    const ask = (candidateRef: unknown) =>
      service.categoryNamesForAssignment(String(id()), {
        roles: ['va'],
        candidateRef: String(candidateRef),
      });
    assert.deepEqual(await ask(mine), ['Data Entry']);
    await assert.rejects(ask(id()), { statusCode: 403 });
  });
});

describe('managing work categories', () => {
  it('lists each role once however it was typed', async () => {
    withCategories([{ name: 'Verification', roles: ['Medical Scribe -  VA'] }]);
    const [podiatry, dental] = [id(), id()];
    const found = (rows: unknown[]) => () => ({ select: async () => rows });
    mock.method(
      Assignment,
      'find',
      found([{ serviceType: 'Medical Scribe- VA', clientId: podiatry }])
    );
    mock.method(
      Job,
      'find',
      found([
        { title: 'medical scribe – va', clientId: dental },
        { title: 'medical scribe – va', clientId: podiatry },
        { title: 'Biller', clientId: id() },
      ])
    );
    mock.method(
      Client,
      'find',
      found([
        { _id: podiatry, companyName: 'Podiatry' },
        { _id: dental, companyName: 'Dental' },
      ])
    );
    const { categories, roles, roleClients } =
      await service.listWorkCategories();
    // Every client with the role, once; a deleted client is left out.
    assert.deepEqual(roleClients, {
      Biller: [],
      'Medical Scribe- VA': ['Dental', 'Podiatry'],
    });
    assert.deepEqual(roles, ['Biller', 'Medical Scribe- VA']);
    // Shown with the listed spelling, so the right box is ticked.
    assert.deepEqual(categories[0].roles, ['Medical Scribe- VA']);
  });

  it('refuses a name that is already used', async () => {
    withCategories([{ name: 'Research' }]);
    await assert.rejects(
      service.createWorkCategory({ name: ' research ', roles: [] }, 'u1'),
      { code: 'WORK_CATEGORY_EXISTS' }
    );
  });

  it('renames it on work already logged, only when the name changed', async () => {
    const [research] = withCategories([{ name: 'Research' }]);
    const update = mock.method(WorkEntry, 'updateMany', async () => ({}));
    const rid = String(research._id);
    await service.updateWorkCategory(rid, { name: 'Research', roles: [VERIFIER] }, String(id()));
    assert.equal(update.mock.callCount(), 0);
    await service.updateWorkCategory(rid, { name: 'Web Research', roles: [] }, String(id()));
    assert.deepEqual((update.mock.calls[0] as any).arguments.slice(0, 2), [
      { taskCategory: 'Research' },
      { $set: { taskCategory: 'Web Research' } },
    ]);
  });

  it('removes one, but never the last', async () => {
    const store = withCategories([{ name: 'Research' }, { name: 'Other' }]);
    const [a, b] = store.map(c => String(c._id));
    await service.deleteWorkCategory(a, String(id()));
    assert.equal(store.length, 1);
    await assert.rejects(service.deleteWorkCategory(b, String(id())), {
      code: 'WORK_CATEGORY_LAST',
    });
  });
});
