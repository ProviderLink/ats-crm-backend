import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  ClaimResult,
  EventIdStore,
  STUCK_AFTER_MS,
  handleEventOnce,
} from './webhookReplayGuard';

type Row = { status: 'processing' | 'done'; claimedAt: Date };

/**
 * In-memory stand-in for the processed-events collection, following the same
 * rules as the Mongo store.
 */
function fakeStore(): EventIdStore & { rows: Map<string, Row> } {
  const rows = new Map<string, Row>();
  return {
    rows,
    async claim(id, _type, now): Promise<ClaimResult> {
      const row = rows.get(id);
      if (!row) {
        rows.set(id, { status: 'processing', claimedAt: now });
        return 'claimed';
      }
      if (row.status === 'done') return 'done';
      if (now.getTime() - row.claimedAt.getTime() > STUCK_AFTER_MS) {
        row.claimedAt = now;
        return 'claimed';
      }
      return 'in-progress';
    },
    async markDone(id) {
      const row = rows.get(id);
      if (row) row.status = 'done';
    },
    async release(id) {
      if (rows.get(id)?.status === 'processing') rows.delete(id);
    },
  };
}

const counter = () => {
  const c = { n: 0, run: async () => void c.n++ };
  return c;
};

test('a new event is handled and marked done', async () => {
  const store = fakeStore();
  const opens = counter();
  assert.equal(
    await handleEventOnce('msg_1', 'email.opened', opens.run, store),
    'processed'
  );
  assert.equal(opens.n, 1);
  assert.equal(store.rows.get('msg_1')?.status, 'done');
});

test('replaying a handled event does not count a second open', async () => {
  const store = fakeStore();
  const opens = counter();
  await handleEventOnce('msg_1', 'email.opened', opens.run, store);
  for (let i = 0; i < 5; i++) {
    assert.equal(
      await handleEventOnce('msg_1', 'email.opened', opens.run, store),
      'duplicate'
    );
  }
  assert.equal(opens.n, 1);
});

test('a handled event stays ignored long after (no takeover of done rows)', async () => {
  const store = fakeStore();
  const opens = counter();
  await handleEventOnce('msg_1', 'email.opened', opens.run, store);
  const later = new Date(Date.now() + 60 * 60 * 1000);
  assert.equal(
    await handleEventOnce('msg_1', 'email.opened', opens.run, store, later),
    'duplicate'
  );
  assert.equal(opens.n, 1);
});

test('copies arriving at the same moment count once; the others are told to retry', async () => {
  const store = fakeStore();
  let clicks = 0;
  const outcomes = await Promise.all(
    Array.from({ length: 10 }, () =>
      handleEventOnce(
        'msg_2',
        'email.clicked',
        async () => {
          await new Promise(r => setTimeout(r, 5));
          clicks++;
        },
        store
      )
    )
  );
  assert.equal(clicks, 1);
  assert.equal(outcomes.filter(o => o === 'processed').length, 1);
  assert.equal(outcomes.filter(o => o === 'in-progress').length, 9);
});

test('different event ids are each handled', async () => {
  const store = fakeStore();
  const opens = counter();
  await handleEventOnce('msg_a', 'email.opened', opens.run, store);
  await handleEventOnce('msg_b', 'email.opened', opens.run, store);
  assert.equal(opens.n, 2);
});

test('a failed event is forgotten so the retry is handled', async () => {
  const store = fakeStore();
  await assert.rejects(
    handleEventOnce(
      'msg_3',
      'email.opened',
      async () => {
        throw new Error('db down');
      },
      store
    ),
    /db down/
  );
  assert.equal(store.rows.has('msg_3'), false);
  const opens = counter();
  assert.equal(
    await handleEventOnce('msg_3', 'email.opened', opens.run, store),
    'processed'
  );
  assert.equal(opens.n, 1);
});

test('server stopped mid-event: early retry is told to retry, the 5-minute retry handles it', async () => {
  const store = fakeStore();
  const t0 = new Date('2026-12-02T00:00:00Z');
  // Simulate a restart: the claim is written but handling never finishes.
  await store.claim('msg_4', 'email.received', t0);

  const stored = counter();
  const at = (ms: number) => new Date(t0.getTime() + ms);
  assert.equal(
    await handleEventOnce(
      'msg_4',
      'email.received',
      stored.run,
      store,
      at(5_000)
    ),
    'in-progress'
  );
  assert.equal(stored.n, 0);
  assert.equal(
    await handleEventOnce(
      'msg_4',
      'email.received',
      stored.run,
      store,
      at(5 * 60_000)
    ),
    'processed'
  );
  assert.equal(stored.n, 1);
  assert.equal(
    await handleEventOnce(
      'msg_4',
      'email.received',
      stored.run,
      store,
      at(6 * 60_000)
    ),
    'duplicate'
  );
  assert.equal(stored.n, 1);
});

test('if marking done fails after handling, the request still succeeds', async () => {
  const store = fakeStore();
  store.markDone = async () => {
    throw new Error('db blip');
  };
  const opens = counter();
  assert.equal(
    await handleEventOnce('msg_5', 'email.opened', opens.run, store),
    'processed'
  );
  assert.equal(
    await handleEventOnce('msg_5', 'email.opened', opens.run, store),
    'in-progress'
  );
  assert.equal(opens.n, 1);
});
