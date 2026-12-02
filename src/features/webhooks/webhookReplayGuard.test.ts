import assert from 'node:assert/strict';
import { test } from 'node:test';
import { EventIdStore, handleEventOnce } from './webhookReplayGuard';

/** In-memory stand-in for the processed-events collection. */
function fakeStore(): EventIdStore & { ids: Set<string> } {
  const ids = new Set<string>();
  return {
    ids,
    async claim(id) {
      if (ids.has(id)) return false;
      ids.add(id);
      return true;
    },
    async release(id) {
      ids.delete(id);
    },
  };
}

test('a new event is handled', async () => {
  const store = fakeStore();
  let opens = 0;
  const outcome = await handleEventOnce(
    'msg_1',
    'email.opened',
    async () => {
      opens++;
    },
    store
  );
  assert.equal(outcome, 'processed');
  assert.equal(opens, 1);
});

test('replaying the same event id does not count a second open', async () => {
  const store = fakeStore();
  let opens = 0;
  const open = async () => {
    opens++;
  };
  await handleEventOnce('msg_1', 'email.opened', open, store);
  for (let i = 0; i < 5; i++) {
    assert.equal(
      await handleEventOnce('msg_1', 'email.opened', open, store),
      'duplicate'
    );
  }
  assert.equal(opens, 1);
});

test('replays sent at the same moment still count once', async () => {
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
});

test('different event ids are each handled', async () => {
  const store = fakeStore();
  let opens = 0;
  const open = async () => {
    opens++;
  };
  await handleEventOnce('msg_a', 'email.opened', open, store);
  await handleEventOnce('msg_b', 'email.opened', open, store);
  assert.equal(opens, 2);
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
  assert.equal(store.ids.has('msg_3'), false);
  let opens = 0;
  assert.equal(
    await handleEventOnce(
      'msg_3',
      'email.opened',
      async () => {
        opens++;
      },
      store
    ),
    'processed'
  );
  assert.equal(opens, 1);
});
