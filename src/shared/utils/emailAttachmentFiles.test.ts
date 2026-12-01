import assert from 'node:assert/strict';
import { test } from 'node:test';

process.env.CLOUDINARY_CLOUD_NAME = 'testcloud';
process.env.API_PUBLIC_URL = 'https://api.example.com/';
// The email service loads the app config, which needs these to be set.
for (const k of [
  'PORT', 'NODE_ENV', 'MONGODB_URI', 'JWT_ACCESS_SECRET', 'JWT_REFRESH_SECRET',
  'JWT_ACCESS_EXPIRES', 'JWT_REFRESH_EXPIRES', 'CLOUDINARY_API_KEY',
  'CLOUDINARY_API_SECRET', 'RESEND_API_KEY', 'ZOOM_ACCOUNT_ID', 'ZOOM_CLIENT_ID',
  'ZOOM_CLIENT_SECRET', 'COMPANY_TIMEZONE', 'COMPANY_EMAIL', 'COMPANY_NAME',
  'SENTRY_DSN', 'ATS_FRONTEND_URL', 'CRM_FRONTEND_URL',
]) {
  process.env[k] ??= k === 'RESEND_API_KEY' ? 're_test' : 'x';
}

import { v2 as cloudinary } from 'cloudinary';
import mongoose from 'mongoose';
import Email from '../../features/emails/email.model';
import { resolveAttachments } from '../../features/emails/email.service';
import {
  isStoredEmailAttachment,
  parseEmailAttachmentApiUrl,
  toEmailAttachmentApiUrl,
} from './emailAttachmentFiles';

cloudinary.config({ cloud_name: 'testcloud', api_key: 'k', api_secret: 's' });

const ID = '64b7f0c2a1b2c3d4e5f60718';
const AUTH =
  'https://res.cloudinary.com/testcloud/raw/authenticated/v1700000000/ats/email-attachments/abc_cv.pdf';
const PUBLIC =
  'https://res.cloudinary.com/testcloud/raw/upload/v1700000000/ats/email-attachments/abc_cv.pdf';
const RESUME =
  'https://res.cloudinary.com/testcloud/raw/authenticated/v1700000000/ats/resumes/abc_cv.pdf';
const RESEND_LINK = 'https://inbound.resend.app/attachments/xyz?token=1';

test('only files in our email-attachment folder count as stored attachments', () => {
  assert.equal(isStoredEmailAttachment(AUTH), true);
  assert.equal(isStoredEmailAttachment(PUBLIC), true);
  assert.equal(isStoredEmailAttachment(RESUME), false);
  assert.equal(isStoredEmailAttachment(RESEND_LINK), false);
  assert.equal(
    isStoredEmailAttachment(
      'https://res.cloudinary.com/othercloud/raw/upload/v1/ats/email-attachments/a.pdf'
    ),
    false
  );
  assert.equal(isStoredEmailAttachment(null), false);
});

test('stored files get our API route; other links are left alone', () => {
  assert.equal(
    toEmailAttachmentApiUrl(AUTH, ID, 2),
    `https://api.example.com/api/v1/ats/emails/${ID}/attachments/2`
  );
  assert.equal(
    toEmailAttachmentApiUrl(PUBLIC, ID, 0),
    `https://api.example.com/api/v1/ats/emails/${ID}/attachments/0`
  );
  assert.equal(toEmailAttachmentApiUrl(RESEND_LINK, ID, 0), RESEND_LINK);
});

test('parses only our own attachment API URLs', () => {
  assert.deepEqual(
    parseEmailAttachmentApiUrl(
      `https://api.example.com/api/v1/ats/emails/${ID}/attachments/3`
    ),
    { emailId: ID, index: 3 }
  );
  for (const url of [
    `https://evil.example.com/api/v1/ats/emails/${ID}/attachments/3`,
    `https://api.example.com.evil.com/api/v1/ats/emails/${ID}/attachments/3`,
    `https://api.example.com/api/v1/ats/emails/${ID}/attachments/3?x=1`,
    `https://api.example.com/api/v1/ats/emails/${ID}/attachments/999`,
    `https://api.example.com/api/v1/ats/emails/nothex/attachments/1`,
    `https://api.example.com/api/v1/ats/candidates/${ID}/files/resume`,
    AUTH,
    '',
    null,
  ]) {
    assert.equal(parseEmailAttachmentApiUrl(url), null, String(url));
  }
});

test('the API never hands out the storage URL of an attachment', () => {
  const email = new Email({
    _id: new mongoose.Types.ObjectId(ID),
    direction: 'inbound',
    from: 'a@b.com',
    to: ['c@d.com'],
    subject: 's',
    attachments: [
      { filename: 'cv.pdf', url: AUTH, contentType: 'application/pdf', size: 1 },
      { filename: 'old.pdf', url: PUBLIC, contentType: 'application/pdf', size: 1 },
      { filename: 'link.pdf', url: RESEND_LINK, contentType: 'application/pdf', size: 1 },
    ],
  });
  const safe = email.toSafeObject();
  assert.deepEqual(
    safe.attachments.map(a => a.url),
    [
      `https://api.example.com/api/v1/ats/emails/${ID}/attachments/0`,
      `https://api.example.com/api/v1/ats/emails/${ID}/attachments/1`,
      RESEND_LINK,
    ]
  );
  assert.ok(!JSON.stringify(safe).includes('res.cloudinary.com'));
  // The stored document keeps the real file.
  assert.equal(email.attachments[0].url, AUTH);
});

test('forwarding swaps our API URL for the stored file; resumes are refused', async t => {
  const source = { attachments: [{ filename: 'cv.pdf', url: AUTH }] };
  t.mock.method(Email, 'findById', (id: string) => ({
    select: async () => (id === ID ? source : null),
  }));

  const api = `https://api.example.com/api/v1/ats/emails/${ID}/attachments/0`;
  const base = { filename: 'cv.pdf', contentType: 'application/pdf', size: 1 };

  assert.deepEqual(await resolveAttachments([{ ...base, url: api }]), [
    { ...base, url: AUTH },
  ]);
  // Freshly uploaded files and outside links pass through unchanged.
  assert.deepEqual(
    await resolveAttachments([
      { ...base, url: AUTH },
      { ...base, url: RESEND_LINK },
    ]),
    [
      { ...base, url: AUTH },
      { ...base, url: RESEND_LINK },
    ]
  );
  // Missing email or index.
  await assert.rejects(
    resolveAttachments([
      { ...base, url: `https://api.example.com/api/v1/ats/emails/${ID}/attachments/5` },
    ]),
    /was not found/
  );
  await assert.rejects(
    resolveAttachments([
      {
        ...base,
        url: 'https://api.example.com/api/v1/ats/emails/64b7f0c2a1b2c3d4e5f60719/attachments/0',
      },
    ]),
    /was not found/
  );
  // Other stored files (a resume) cannot be mailed out through the form.
  await assert.rejects(
    resolveAttachments([{ ...base, url: RESUME }]),
    /not an email attachment/
  );
  assert.deepEqual(await resolveAttachments(undefined), []);
});

test('sending hands Resend the bytes of stored files, never a link', async t => {
  const { toResendAttachments } = await import('./email');
  const fetched: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    fetched.push(String(url));
    return new Response(Buffer.from('PDFDATA'), { status: 200 });
  });
  const out = await toResendAttachments([
    { filename: 'cv.pdf', url: AUTH },
    { filename: 'link.pdf', url: RESEND_LINK },
  ]);
  assert.equal(out?.length, 2);
  assert.deepEqual(out![0], { filename: 'cv.pdf', content: Buffer.from('PDFDATA') });
  assert.deepEqual(out![1], { filename: 'link.pdf', path: RESEND_LINK });
  // The stored file was fetched through a signed download link on the server.
  assert.equal(fetched.length, 1);
  assert.match(fetched[0], /^https:\/\/api\.cloudinary\.com\/v1_1\/testcloud\/raw\/download\?/);
  assert.match(fetched[0], /type=authenticated/);
  assert.equal(await toResendAttachments([]), undefined);
});

test('a stored file that cannot be loaded fails the send instead of going out without it', async t => {
  const { toResendAttachments } = await import('./email');
  t.mock.method(globalThis, 'fetch', async () => new Response('no', { status: 404 }));
  await assert.rejects(
    toResendAttachments([{ filename: 'cv.pdf', url: AUTH }]),
    /Could not attach cv\.pdf/
  );
});
