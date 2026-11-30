import assert from 'node:assert/strict';
import { test } from 'node:test';

process.env.CLOUDINARY_CLOUD_NAME = 'testcloud';
process.env.API_PUBLIC_URL = 'https://api.example.com/';

import { v2 as cloudinary } from 'cloudinary';
import {
  contentTypeFor,
  parseStoredFileUrl,
  serverFetchUrl,
  toCandidateFileApiUrl,
  withoutSignature,
} from './candidateFiles';

cloudinary.config({ cloud_name: 'testcloud', api_key: 'k', api_secret: 's' });

const ID = '64b7f0c2a1b2c3d4e5f60718';
const PUBLIC =
  'https://res.cloudinary.com/testcloud/raw/upload/v1700000000/ats/resumes/abc_cv.pdf';
const PRIVATE =
  'https://res.cloudinary.com/testcloud/raw/private/v1700000000/ats/resumes/abc_cv.pdf';

const AUTH =
  'https://res.cloudinary.com/testcloud/raw/authenticated/v1700000000/ats/resumes/abc_cv.pdf';

test('parses public, private and authenticated raw files in our cloud', () => {
  assert.deepEqual(parseStoredFileUrl(AUTH), {
    resourceType: 'raw',
    type: 'authenticated',
    publicId: 'ats/resumes/abc_cv.pdf',
  });
  assert.deepEqual(parseStoredFileUrl(PUBLIC), {
    resourceType: 'raw',
    type: 'upload',
    publicId: 'ats/resumes/abc_cv.pdf',
  });
  assert.deepEqual(parseStoredFileUrl(PRIVATE), {
    resourceType: 'raw',
    type: 'private',
    publicId: 'ats/resumes/abc_cv.pdf',
  });
});

test('ignores other clouds, other hosts, http and junk', () => {
  for (const url of [
    'https://res.cloudinary.com/othercloud/raw/upload/v1/ats/resumes/a.pdf',
    'https://evil.example.com/testcloud/raw/upload/v1/a.pdf',
    'http://res.cloudinary.com/testcloud/raw/upload/v1/a.pdf',
    'https://res.cloudinary.com.evil.com/testcloud/raw/upload/v1/a.pdf',
    'https://www.behance.net/someone',
    'not a url',
    '',
    null,
    undefined,
  ]) {
    assert.equal(parseStoredFileUrl(url), null, String(url));
  }
});

test('hands users the API route, never the storage URL', () => {
  const expected = `https://api.example.com/api/v1/ats/candidates/${ID}/files/resume`;
  assert.equal(toCandidateFileApiUrl(PUBLIC, ID, 'resume'), expected);
  assert.equal(toCandidateFileApiUrl(PRIVATE, ID, 'resume'), expected);
  assert.equal(
    toCandidateFileApiUrl(PRIVATE, ID, 'portfolio'),
    `https://api.example.com/api/v1/ats/candidates/${ID}/files/portfolio`
  );
});

test('leaves empty values and external links unchanged', () => {
  assert.equal(toCandidateFileApiUrl(null, ID, 'portfolio'), null);
  assert.equal(toCandidateFileApiUrl('', ID, 'resume'), '');
  assert.equal(
    toCandidateFileApiUrl('https://example.com/cv.pdf', ID, 'resume'),
    'https://example.com/cv.pdf'
  );
});

test('server fetch URL: signed download link for authenticated files', () => {
  const url = new URL(serverFetchUrl(AUTH)!);
  assert.equal(url.pathname, '/v1_1/testcloud/raw/download');
  assert.equal(url.searchParams.get('type'), 'authenticated');
  assert.ok(url.searchParams.get('signature'));
});

test('server fetch URL: short-lived signed download link for private files', () => {
  const before = Math.floor(Date.now() / 1000);
  const url = new URL(serverFetchUrl(PRIVATE)!);
  assert.equal(url.hostname, 'api.cloudinary.com');
  assert.equal(url.pathname, '/v1_1/testcloud/raw/download');
  assert.equal(url.searchParams.get('public_id'), 'ats/resumes/abc_cv.pdf');
  assert.equal(url.searchParams.get('type'), 'private');
  assert.ok(url.searchParams.get('signature'));
  const expires = Number(url.searchParams.get('expires_at'));
  assert.ok(
    expires > before && expires <= before + 61,
    `expires_at ${expires}`
  );
});

test('server fetch URL: legacy public files via the download API too (no CDN cache)', () => {
  const url = new URL(serverFetchUrl(PUBLIC)!);
  assert.equal(url.pathname, '/v1_1/testcloud/raw/download');
  assert.equal(url.searchParams.get('type'), 'upload');
  assert.ok(url.searchParams.get('expires_at'));
});

test('signed private URLs are parsed, and stored without the signature', () => {
  const signed =
    'https://res.cloudinary.com/testcloud/raw/private/s--budH6bta--/v1700000000/ats/resumes/abc_cv.pdf';
  assert.equal(withoutSignature(signed), PRIVATE);
  assert.equal(withoutSignature(PRIVATE), PRIVATE);
  assert.equal(withoutSignature(PUBLIC), PUBLIC);
  assert.equal(
    withoutSignature(
      'https://res.cloudinary.com/testcloud/raw/authenticated/s--x1Y2--/v1700000000/ats/resumes/abc_cv.pdf'
    ),
    AUTH
  );
  assert.equal(parseStoredFileUrl(signed)?.publicId, 'ats/resumes/abc_cv.pdf');
});

test('server fetch URL: anything else is null', () => {
  assert.equal(serverFetchUrl('https://example.com/cv.pdf'), null);
  assert.equal(serverFetchUrl(null), null);
});

test('content type from the file name; unknown types download', () => {
  assert.equal(contentTypeFor('CV.PDF'), 'application/pdf');
  assert.equal(
    contentTypeFor('cv.docx'),
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
  );
  assert.equal(contentTypeFor('evil.html'), 'application/octet-stream');
  assert.equal(contentTypeFor(null), 'application/octet-stream');
});
