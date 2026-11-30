/*
 * The session check runs during the handshake, so the client's first messages
 * (sent on 'connect', as the frontend does) are handled even while the
 * database lookup is slow; and a token from an ended session is closed by the
 * server, which the frontend answers by refreshing and reconnecting. Real
 * socket.io server and client over localhost; the lookup is stubbed.
 */
import assert from 'node:assert/strict';
import http from 'node:http';
import { afterEach, mock, test } from 'node:test';

process.env.JWT_ACCESS_SECRET ??= 'socket-test-access';
for (const k of [
  'PORT', 'NODE_ENV', 'MONGODB_URI', 'JWT_REFRESH_SECRET', 'JWT_ACCESS_EXPIRES',
  'JWT_REFRESH_EXPIRES', 'CLOUDINARY_CLOUD_NAME', 'CLOUDINARY_API_KEY',
  'CLOUDINARY_API_SECRET', 'RESEND_API_KEY', 'ZOOM_ACCOUNT_ID', 'ZOOM_CLIENT_ID',
  'ZOOM_CLIENT_SECRET', 'COMPANY_TIMEZONE', 'COMPANY_EMAIL', 'COMPANY_NAME',
  'SENTRY_DSN', 'ATS_FRONTEND_URL', 'CRM_FRONTEND_URL', 'API_PUBLIC_URL',
]) {
  process.env[k] ??= k === 'API_PUBLIC_URL' ? 'https://api.example.com/' : 'x';
}

import jwt from 'jsonwebtoken';
import { Server } from 'socket.io';
import { io as connect, type Socket as ClientSocket } from 'socket.io-client';
import { env } from '../config/env';
import { buildPermissionsForRoles } from '../features/users/user.service';
import * as sessionRevocation from '../shared/utils/sessionRevocation';
import { initializeAtsSocket } from './ats.socket';
import { initializeCrmSocket } from './crm.socket';

const USER = '64b7f0c2a1b2c3d4e5f60718';
const token = (tv: number) =>
  jwt.sign(
    {
      _id: USER,
      roles: ['admin'],
      appAccess: ['ats', 'crm'],
      permissions: buildPermissionsForRoles(['admin']),
      tv,
    },
    env.JWT_ACCESS_SECRET
  );

/** The user's live state, returned after `delayMs` like a slow database. */
const stubLookup = (delayMs: number, tokenVersion = 0, isActive = true) =>
  mock.method(sessionRevocation, 'getSessionState', async () => {
    await new Promise(r => setTimeout(r, delayMs));
    return { tokenVersion, isActive };
  });

async function startServer() {
  const server = http.createServer();
  const io = new Server(server);
  initializeAtsSocket(io);
  initializeCrmSocket(io);
  await new Promise<void>(r => server.listen(0, r));
  const port = (server.address() as { port: number }).port;
  const clients: ClientSocket[] = [];
  return {
    io,
    open: (ns: string, tok: string) => {
      const c = connect(`http://localhost:${port}${ns}`, {
        auth: { token: tok },
        transports: ['websocket'],
        reconnection: false,
      });
      clients.push(c);
      return c;
    },
    close: () => {
      clients.forEach(c => c.close());
      io.close();
      server.close();
    },
  };
}

afterEach(() => mock.restoreAll());

for (const delay of [0, 40, 250]) {
  test(`messages sent on connect are handled (lookup ${delay} ms)`, async () => {
    stubLookup(delay);
    const s = await startServer();
    try {
      const c = s.open('/ats', token(0));
      const answer = await new Promise<string>(resolve => {
        c.on('connect', () => {
          // Exactly what the frontend's requestPresence() does on connect.
          c.emit('presence:subscribe', (ids: string[]) =>
            resolve('answered ' + JSON.stringify(ids))
          );
          c.emit('join:job', 'job-1');
        });
        setTimeout(() => resolve('no answer'), 2000);
      });
      assert.match(answer, /^answered/);
      // join:job is fire-and-forget; give the server a moment to process it.
      await new Promise(r => setTimeout(r, 50));
      const inRoom = await s.io.of('/ats').in('job:job-1').fetchSockets();
      assert.equal(inRoom.length, 1);
    } finally {
      s.close();
    }
  });
}

for (const ns of ['/ats', '/crm']) {
  test(`${ns}: a token from an ended session is closed by the server`, async () => {
    stubLookup(40, 1); // the user is now at version 1; the token says 0
    const s = await startServer();
    try {
      const c = s.open(ns, token(0));
      const reason = await new Promise<string>(resolve => {
        c.on('disconnect', r => resolve(r));
        c.on('connect_error', e => resolve('connect_error: ' + e.message));
        setTimeout(() => resolve('still connected'), 2000);
      });
      // 'io server disconnect' is what the frontend's recovery (refresh the
      // token, reconnect) listens for; a connect_error would not be retried.
      assert.equal(reason, 'io server disconnect');
    } finally {
      s.close();
    }
  });

  test(`${ns}: a deactivated user's socket is closed by the server`, async () => {
    stubLookup(0, 0, false);
    const s = await startServer();
    try {
      const c = s.open(ns, token(0));
      const reason = await new Promise<string>(resolve => {
        c.on('disconnect', r => resolve(r));
        setTimeout(() => resolve('still connected'), 2000);
      });
      assert.equal(reason, 'io server disconnect');
    } finally {
      s.close();
    }
  });

  test(`${ns}: a lookup that fails closes the socket`, async () => {
    mock.method(sessionRevocation, 'getSessionState', async () => {
      throw new Error('database down');
    });
    const s = await startServer();
    try {
      const c = s.open(ns, token(0));
      const reason = await new Promise<string>(resolve => {
        c.on('disconnect', r => resolve(r));
        setTimeout(() => resolve('still connected'), 2000);
      });
      assert.equal(reason, 'io server disconnect');
    } finally {
      s.close();
    }
  });
}
