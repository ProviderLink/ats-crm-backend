/*
 * Restricted users (interviewers) must not join the realtime rooms that carry
 * every candidate's data. Uses a stand-in socket.io namespace, so no network.
 */
import assert from 'node:assert/strict';
import { mock, test } from 'node:test';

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
import { env } from '../config/env';
import { buildPermissionsForRoles } from '../features/users/user.service';
import type { UserRole } from '../features/users/user.types';
import * as sessionRevocation from '../shared/utils/sessionRevocation';
import { initializeAtsSocket } from './ats.socket';

// Every test token belongs to a live session.
mock.method(sessionRevocation, 'getSessionState', async () => ({
  tokenVersion: 0,
  isActive: true,
}));

async function roomsFor(roles: UserRole[]): Promise<string[]> {
  let onConnection: ((s: unknown) => void) | undefined;
  let middleware: ((s: unknown, next: () => void) => void) | undefined;
  const namespace = {
    on: (event: string, cb: (s: unknown) => void) => {
      if (event === 'connection') onConnection = cb;
    },
    use: (fn: typeof middleware) => {
      middleware = fn;
    },
    to: () => ({ emit: () => undefined }),
    emit: () => undefined,
  };
  initializeAtsSocket({ of: () => namespace } as never);

  const joined: string[] = [];
  const token = jwt.sign(
    {
      _id: '64b7f0c2a1b2c3d4e5f60718',
      roles,
      appAccess: ['ats'],
      permissions: buildPermissionsForRoles(roles),
    },
    env.JWT_ACCESS_SECRET
  );
  await handshake(middleware!, onConnection!, {
    id: 'sock-' + roles.join('-'),
    handshake: { auth: { token }, headers: {} },
    data: {},
    join: (room: string) => joined.push(room),
    leave: () => undefined,
    on: () => undefined,
    disconnected: false,
    disconnect: () => undefined,
    emit: () => undefined,
  });
  return joined;
}

/** What socket.io does: the handshake middleware first, then 'connection'. */
async function handshake(
  middleware: (s: unknown, next: () => void) => void,
  onConnection: (s: unknown) => void,
  socket: Record<string, unknown>
): Promise<void> {
  await new Promise<void>(resolve => middleware(socket, resolve));
  onConnection(socket);
}

const CANDIDATE_ROOMS = ['applications', 'candidates', 'scorecards'];

test('an interviewer joins only their own room, not the candidate rooms', async () => {
  const rooms = await roomsFor(['interviewer']);
  assert.ok(rooms.includes('user:64b7f0c2a1b2c3d4e5f60718'));
  for (const r of CANDIDATE_ROOMS) assert.ok(!rooms.includes(r), r);
  // Non-candidate rooms they could already read are unchanged.
  assert.ok(rooms.includes('team'));
  assert.ok(rooms.includes('tags'));
});

test('admin, recruiter, hiring manager and coordinator still join the candidate rooms', async () => {
  for (const roles of [
    ['admin'],
    ['recruiter'],
    ['hiring_manager'],
    ['coordinator'],
    ['interviewer', 'recruiter'],
  ] as UserRole[][]) {
    const rooms = await roomsFor(roles);
    for (const r of CANDIDATE_ROOMS) assert.ok(rooms.includes(r), `${roles} ${r}`);
  }
});

/** Connect one fake socket to a namespace; report rooms and whether it was closed. */
async function connectTo(
  init: (io: never) => void,
  claims: Record<string, unknown>
): Promise<{ joined: string[]; closed: boolean }> {
  let onConnection: ((s: unknown) => void) | undefined;
  let middleware: ((s: unknown, next: () => void) => void) | undefined;
  const namespace = {
    on: (event: string, cb: (s: unknown) => void) => {
      if (event === 'connection') onConnection = cb;
    },
    to: () => ({ emit: () => undefined }),
    use: (fn: typeof middleware) => {
      middleware = fn;
    },
    in: () => ({ disconnectSockets: () => undefined }),
    emit: () => undefined,
  };
  init({ of: () => namespace } as never);
  const joined: string[] = [];
  let closed = false;
  const token = jwt.sign(claims, env.JWT_ACCESS_SECRET);
  await handshake(middleware!, onConnection!, {
    id: 'sock-x',
    handshake: { auth: { token }, headers: {} },
    data: {},
    join: (room: string) => joined.push(room),
    leave: () => undefined,
    on: () => undefined,
    get disconnected() {
      return closed;
    },
    disconnect: () => {
      closed = true;
    },
    emit: () => undefined,
  });
  return { joined, closed };
}

test('a token from an ended session cannot open a realtime connection', async () => {
  const { initializeCrmSocket } = await import('./crm.socket');
  const live = mock.method(sessionRevocation, 'getSessionState', async () => ({
    tokenVersion: 1,
    isActive: true,
  }));
  try {
    const claims = {
      _id: '64b7f0c2a1b2c3d4e5f60718',
      roles: ['admin'],
      appAccess: ['ats', 'crm'],
      permissions: buildPermissionsForRoles(['admin']),
    };
    // tv 0 (or missing) while the user is now at 1: refused on both apps.
    for (const init of [initializeAtsSocket, initializeCrmSocket]) {
      const stale = await connectTo(init as never, { ...claims, tv: 0 });
      assert.equal(stale.closed, true);
      assert.deepEqual(stale.joined, []);
      const current = await connectTo(init as never, { ...claims, tv: 1 });
      assert.equal(current.closed, false);
      assert.ok(current.joined.includes('user:64b7f0c2a1b2c3d4e5f60718'));
    }
  } finally {
    live.mock.restore();
  }
});

test('a deactivated user cannot open a realtime connection', async () => {
  const off = mock.method(sessionRevocation, 'getSessionState', async () => ({
    tokenVersion: 0,
    isActive: false,
  }));
  try {
    const r = await connectTo(initializeAtsSocket as never, {
      _id: '64b7f0c2a1b2c3d4e5f60718',
      roles: ['admin'],
      appAccess: ['ats'],
      permissions: buildPermissionsForRoles(['admin']),
    });
    assert.equal(r.closed, true);
    assert.deepEqual(r.joined, []);
  } finally {
    off.mock.restore();
  }
});
