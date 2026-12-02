import assert from 'node:assert/strict';
import { test } from 'node:test';

// The error handler's imports read the environment at load time.
const ENV: Record<string, string> = {
  PORT: '0',
  NODE_ENV: 'test',
  MONGODB_URI: 'mongodb://127.0.0.1:1/unused',
  JWT_ACCESS_SECRET: 'eh-test-access',
  JWT_REFRESH_SECRET: 'eh-test-refresh',
  JWT_ACCESS_EXPIRES: '15m',
  JWT_REFRESH_EXPIRES: '7d',
  CLOUDINARY_CLOUD_NAME: 'testcloud',
  CLOUDINARY_API_KEY: 'k',
  CLOUDINARY_API_SECRET: 's',
  RESEND_API_KEY: 'x',
  ZOOM_ACCOUNT_ID: 'x',
  ZOOM_CLIENT_ID: 'x',
  ZOOM_CLIENT_SECRET: 'x',
  COMPANY_TIMEZONE: 'UTC',
  COMPANY_EMAIL: 'test@example.invalid',
  COMPANY_NAME: 'Test',
  SENTRY_DSN: 'https://x@o0.ingest.sentry.io/0',
  ATS_FRONTEND_URL: 'http://localhost',
  CRM_FRONTEND_URL: 'http://localhost',
  API_PUBLIC_URL: 'https://api.example.com/',
};
for (const [k, v] of Object.entries(ENV)) process.env[k] ??= v;

import express from 'express';
import errorHandler from './errorHandler';

async function postRaw(body: string) {
  const app = express();
  app.use(express.json());
  app.post('/x', (_req, res) => {
    res.json({ ok: true });
  });
  app.use(errorHandler);
  const server = app.listen(0);
  await new Promise(r => server.once('listening', r));
  const port = (server.address() as { port: number }).port;
  try {
    const r = await fetch(`http://127.0.0.1:${port}/x`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body,
    });
    return { status: r.status, json: (await r.json()) as any };
  } finally {
    server.close();
  }
}

test('a body that is not valid JSON answers 400, not 500', async () => {
  const r = await postRaw('{"type": "email.opened",');
  assert.equal(r.status, 400);
  assert.equal(r.json.success, false);
  assert.equal(r.json.error.code, 'INVALID_JSON');
});

test('valid JSON still reaches the route', async () => {
  const r = await postRaw('{"a":1}');
  assert.equal(r.status, 200);
  assert.equal(r.json.ok, true);
});
