import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  ClaimResult,
  EventIdStore,
  STUCK_AFTER_MS,
  handleEventOnce,
} from './webhookReplayGuard';

type Row = { status: 'processing' | 'done'; claimedAt: Date; token: string };

/**
 * In-memory stand-in for the processed-events collection, following the same
 * rules as the Mongo store.
 */
function fakeStore(): EventIdStore & { rows: Map<string, Row> } {
  const rows = new Map<string, Row>();
  return {
    rows,
    async claim(id, _type, now, token): Promise<ClaimResult> {
      const row = rows.get(id);
      if (!row) {
        rows.set(id, { status: 'processing', claimedAt: now, token });
        return 'claimed';
      }
      if (row.status === 'done') return 'done';
      if (now.getTime() - row.claimedAt.getTime() > STUCK_AFTER_MS) {
        row.claimedAt = now;
        row.token = token;
        return 'claimed';
      }
      return 'in-progress';
    },
    async markDone(id, token) {
      const row = rows.get(id);
      if (row?.status !== 'processing' || row.token !== token) return false;
      row.status = 'done';
      return true;
    },
    async release(id, token) {
      const row = rows.get(id);
      if (row?.status === 'processing' && row.token === token) rows.delete(id);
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
  await store.claim('msg_4', 'email.received', t0, 'dead-request');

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

test('if marking done keeps failing after handling, the request still succeeds', async () => {
  const store = fakeStore();
  let tries = 0;
  store.markDone = async () => {
    tries++;
    throw new Error('db blip');
  };
  const opens = counter();
  assert.equal(
    await handleEventOnce('msg_5', 'email.opened', opens.run, store, new Date(), [1, 1]),
    'processed'
  );
  assert.equal(tries, 3, 'one try and two retries');
  assert.equal(
    await handleEventOnce('msg_5', 'email.opened', opens.run, store),
    'in-progress'
  );
  assert.equal(opens.n, 1);
});

test('the stuck limit is 4 minutes, below Resend\'s 5-minute retry', () => {
  assert.equal(STUCK_AFTER_MS, 4 * 60_000);
});

test('a row stuck for 3 minutes is not taken over; at 4+ minutes it is', async () => {
  const store = fakeStore();
  const t0 = new Date('2026-12-02T00:00:00Z');
  await store.claim('msg_s', 'email.opened', t0, 'dead-request');
  const opens = counter();
  const at = (ms: number) => new Date(t0.getTime() + ms);
  assert.equal(
    await handleEventOnce('msg_s', 'email.opened', opens.run, store, at(3 * 60_000)),
    'in-progress'
  );
  assert.equal(
    await handleEventOnce('msg_s', 'email.opened', opens.run, store, at(4 * 60_000 + 1)),
    'processed'
  );
  assert.equal(opens.n, 1);
});

test('a failed "mark done" is retried, so a later replay is ignored', async () => {
  const store = fakeStore();
  const realMarkDone = store.markDone.bind(store);
  let failuresLeft = 2;
  store.markDone = async (id, token) => {
    if (failuresLeft-- > 0) throw new Error('db blip');
    return realMarkDone(id, token);
  };
  const opens = counter();
  const t0 = new Date();
  assert.equal(
    await handleEventOnce('msg_r', 'email.opened', opens.run, store, t0, [1, 1]),
    'processed'
  );
  assert.equal(store.rows.get('msg_r')?.status, 'done');
  // A captured copy replayed 3 minutes later (inside the 5-minute signature
  // window) is ignored, not taken over and counted again.
  const later = new Date(t0.getTime() + 3 * 60_000);
  assert.equal(
    await handleEventOnce('msg_r', 'email.opened', opens.run, store, later),
    'duplicate'
  );
  assert.equal(opens.n, 1);
});

test('a slow request that was taken over cannot finish or delete the new owner\'s row', async () => {
  const store = fakeStore();
  const t0 = new Date('2026-12-02T00:00:00Z');
  const at = (ms: number) => new Date(t0.getTime() + ms);

  // Request A claims and then hangs.
  let releaseA!: () => void;
  const aCanFinish = new Promise<void>(r => (releaseA = r));
  const slowA = handleEventOnce(
    'msg_t',
    'email.received',
    async () => {
      await aCanFinish;
      throw new Error('resend api timed out');
    },
    store,
    t0
  );
  await new Promise(r => setImmediate(r));
  const tokenA = store.rows.get('msg_t')?.token;

  // Request B takes over after 5 minutes but is itself still running.
  let releaseB!: () => void;
  const bCanFinish = new Promise<void>(r => (releaseB = r));
  const slowB = handleEventOnce(
    'msg_t',
    'email.received',
    () => bCanFinish,
    store,
    at(5 * 60_000)
  );
  await new Promise(r => setImmediate(r));
  const tokenB = store.rows.get('msg_t')?.token;
  assert.notEqual(tokenA, tokenB);

  // A finally fails. Its cleanup must leave B's row alone.
  releaseA();
  await assert.rejects(slowA, /timed out/);
  assert.equal(store.rows.get('msg_t')?.status, 'processing');
  assert.equal(store.rows.get('msg_t')?.token, tokenB);

  // So a third copy meanwhile is told to retry, not run a third time.
  const third = counter();
  assert.equal(
    await handleEventOnce('msg_t', 'email.received', third.run, store, at(5 * 60_000 + 5_000)),
    'in-progress'
  );
  assert.equal(third.n, 0);

  releaseB();
  assert.equal(await slowB, 'processed');
  assert.equal(store.rows.get('msg_t')?.status, 'done');
});

test('a slow request that was taken over does not mark the row done for the new owner', async () => {
  const store = fakeStore();
  const t0 = new Date('2026-12-02T00:00:00Z');
  await store.claim('msg_u', 'email.opened', t0, 'old-token');
  await store.claim('msg_u', 'email.opened', new Date(t0.getTime() + 5 * 60_000), 'new-token');
  assert.equal(await store.markDone('msg_u', 'old-token'), false);
  assert.equal(store.rows.get('msg_u')?.status, 'processing');
  assert.equal(await store.markDone('msg_u', 'new-token'), true);
  assert.equal(store.rows.get('msg_u')?.status, 'done');
});
