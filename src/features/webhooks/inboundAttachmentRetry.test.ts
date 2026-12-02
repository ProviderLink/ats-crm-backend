import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  ATTACHMENT_RETRY_WINDOW_MS,
  shouldRetryAttachments,
} from './inboundAttachmentRetry';

const now = Date.parse('2026-12-02T12:00:00.000Z');
const ago = (ms: number) => new Date(now - ms).toISOString();

test('retries attachments for a fresh event', () => {
  assert.equal(shouldRetryAttachments(ago(0), now), true);
  assert.equal(shouldRetryAttachments(ago(5 * 60 * 1000), now), true);
  assert.equal(shouldRetryAttachments(ago(7.6 * 60 * 60 * 1000), now), true);
});

test('stops retrying once the event is older than the window', () => {
  assert.equal(shouldRetryAttachments(ago(ATTACHMENT_RETRY_WINDOW_MS - 1), now), true);
  assert.equal(shouldRetryAttachments(ago(ATTACHMENT_RETRY_WINDOW_MS), now), false);
  // Resend's last two attempts (about 17.5 h and 27.5 h) store the reply.
  assert.equal(shouldRetryAttachments(ago(17.5 * 60 * 60 * 1000), now), false);
  assert.equal(shouldRetryAttachments(ago(27.5 * 60 * 60 * 1000), now), false);
});

test('missing or unreadable event time keeps the old behaviour', () => {
  assert.equal(shouldRetryAttachments(undefined, now), false);
  assert.equal(shouldRetryAttachments('', now), false);
  assert.equal(shouldRetryAttachments('not a date', now), false);
  assert.equal(shouldRetryAttachments(123 as unknown as string, now), false);
});

test('small clock skew is fine, a far-future time is not trusted', () => {
  assert.equal(shouldRetryAttachments(ago(-5 * 60 * 1000), now), true);
  assert.equal(shouldRetryAttachments(ago(-2 * 60 * 60 * 1000), now), false);
});
