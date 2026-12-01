import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  ConfirmationTarget,
  sendApplicationConfirmationOnce,
} from './applicationConfirmation';

/** A stand-in email log: records each send, answers "already sent?" from it. */
function fakeLog() {
  const sent: ConfirmationTarget[] = [];
  const deps = (target: ConfirmationTarget, delayMs = 0) => ({
    alreadySent: async (t: ConfirmationTarget) => {
      await new Promise(r => setTimeout(r, delayMs));
      return sent.some(
        s =>
          s.jobId === t.jobId &&
          (s.candidateId === t.candidateId ||
            s.email.toLowerCase() === t.email.toLowerCase())
      );
    },
    send: async () => {
      await new Promise(r => setTimeout(r, delayMs));
      sent.push(target);
    },
  });
  return { sent, deps };
}

const A = { candidateId: 'c1', email: 'ana@example.com', jobId: 'j1' };

test('first application to a job sends the confirmation', async () => {
  const log = fakeLog();
  assert.equal(await sendApplicationConfirmationOnce(A, log.deps(A)), 'sent');
  assert.equal(log.sent.length, 1);
});

test('applying again to the same job does not send a second one', async () => {
  const log = fakeLog();
  await sendApplicationConfirmationOnce(A, log.deps(A));
  assert.equal(
    await sendApplicationConfirmationOnce(A, log.deps(A)),
    'skipped'
  );
  assert.equal(log.sent.length, 1);
});

test('same address in different case for the same job is skipped', async () => {
  const log = fakeLog();
  await sendApplicationConfirmationOnce(A, log.deps(A));
  const B = { candidateId: 'c2', email: 'ANA@Example.com', jobId: 'j1' };
  assert.equal(
    await sendApplicationConfirmationOnce(B, log.deps(B)),
    'skipped'
  );
  assert.equal(log.sent.length, 1);
});

test('applying to a different job still sends that job a confirmation', async () => {
  const log = fakeLog();
  await sendApplicationConfirmationOnce(A, log.deps(A));
  const other = { ...A, jobId: 'j2' };
  assert.equal(
    await sendApplicationConfirmationOnce(other, log.deps(other)),
    'sent'
  );
  assert.equal(log.sent.length, 2);
});

test('two submits at the same moment send only one email', async () => {
  const log = fakeLog();
  const results = await Promise.all([
    sendApplicationConfirmationOnce(A, log.deps(A, 20)),
    sendApplicationConfirmationOnce(A, log.deps(A, 20)),
  ]);
  assert.deepEqual(results.sort(), ['sent', 'skipped']);
  assert.equal(log.sent.length, 1);
});

test('a send that throws can be retried by the next submit', async () => {
  const log = fakeLog();
  await assert.rejects(
    sendApplicationConfirmationOnce(A, {
      alreadySent: async () => false,
      send: async () => {
        throw new Error('provider down');
      },
    })
  );
  assert.equal(await sendApplicationConfirmationOnce(A, log.deps(A)), 'sent');
});
