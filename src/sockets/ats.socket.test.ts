/*
 * Restricted users (interviewers) must not join the realtime rooms that carry
 * every candidate's data. Uses a stand-in socket.io namespace, so no network.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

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
import { initializeAtsSocket } from './ats.socket';

function roomsFor(roles: UserRole[]): string[] {
  let onConnection: ((s: unknown) => void) | undefined;
  const namespace = {
    on: (event: string, cb: (s: unknown) => void) => {
      if (event === 'connection') onConnection = cb;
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
  onConnection!({
    id: 'sock-' + roles.join('-'),
    handshake: { auth: { token }, headers: {} },
    data: {},
    join: (room: string) => joined.push(room),
    leave: () => undefined,
    on: () => undefined,
    disconnect: () => undefined,
    emit: () => undefined,
  });
  return joined;
}

const CANDIDATE_ROOMS = ['applications', 'candidates', 'scorecards'];

test('an interviewer joins only their own room, not the candidate rooms', () => {
  const rooms = roomsFor(['interviewer']);
  assert.ok(rooms.includes('user:64b7f0c2a1b2c3d4e5f60718'));
  for (const r of CANDIDATE_ROOMS) assert.ok(!rooms.includes(r), r);
  // Non-candidate rooms they could already read are unchanged.
  assert.ok(rooms.includes('team'));
  assert.ok(rooms.includes('tags'));
});

test('admin, recruiter, hiring manager and coordinator still join the candidate rooms', () => {
  for (const roles of [
    ['admin'],
    ['recruiter'],
    ['hiring_manager'],
    ['coordinator'],
    ['interviewer', 'recruiter'],
  ] as UserRole[][]) {
    const rooms = roomsFor(roles);
    for (const r of CANDIDATE_ROOMS) assert.ok(rooms.includes(r), `${roles} ${r}`);
  }
});
