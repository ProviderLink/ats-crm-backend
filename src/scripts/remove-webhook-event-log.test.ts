import assert from 'node:assert/strict';
import { test } from 'node:test';
import { COLLECTION, removeWebhookEventLog } from './remove-webhook-event-log';

function fakeDb(rows: number | null) {
  const state = { rows, dropped: [] as string[] };
  const db = {
    listCollections: (f: { name: string }) => ({
      toArray: async () =>
        state.rows !== null && f.name === COLLECTION ? [{ name: f.name }] : [],
    }),
    collection: (name: string) => ({
      countDocuments: async () => state.rows ?? 0,
      drop: async () => {
        state.dropped.push(name);
        state.rows = null;
      },
    }),
  };
  return { db, state };
}

test('dry run counts rows and drops nothing', async () => {
  const { db, state } = fakeDb(42);
  assert.deepEqual(await removeWebhookEventLog(db, false), {
    exists: true,
    rows: 42,
    dropped: false,
  });
  assert.deepEqual(state.dropped, []);
});

test('apply drops only the webhook event collection', async () => {
  const { db, state } = fakeDb(3);
  const res = await removeWebhookEventLog(db, true);
  assert.equal(res.dropped, true);
  assert.deepEqual(state.dropped, [COLLECTION]);
  assert.equal(COLLECTION, 'processedwebhookevents');
});

test('running again after the drop is a no-op', async () => {
  const { db, state } = fakeDb(3);
  await removeWebhookEventLog(db, true);
  assert.deepEqual(await removeWebhookEventLog(db, true), {
    exists: false,
    rows: 0,
    dropped: false,
  });
  assert.deepEqual(state.dropped, [COLLECTION]);
});
