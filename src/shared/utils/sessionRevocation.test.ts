/*
 * Logout, deactivation, role / permission changes and password changes must
 * end existing access tokens at once, not when they expire. These tests run
 * the real auth router and `authenticate` middleware over HTTP; the User
 * model is replaced with an in-memory stand-in, so no MongoDB is needed.
 */
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, mock, test } from 'node:test';
import type { AddressInfo } from 'node:net';

const ENV: Record<string, string> = {
  PORT: '0',
  NODE_ENV: 'test',
  MONGODB_URI: 'mongodb://127.0.0.1:1/unused',
  JWT_ACCESS_SECRET: 'revocation-test-access',
  JWT_REFRESH_SECRET: 'revocation-test-refresh',
  JWT_ACCESS_EXPIRES: '2h',
  JWT_REFRESH_EXPIRES: '12h',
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

import bcrypt from 'bcryptjs';
import cookieParser from 'cookie-parser';
import express from 'express';
import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';
import { env } from '../../config/env';
import * as activityLogService from '../../features/activity-logs/activityLog.service';
import authRouter from '../../features/auth/auth.routes';
import Assignment from '../../features/assignments/assignment.model';
import Client from '../../features/clients/client.model';
import * as clientService from '../../features/clients/client.service';
import Job from '../../features/jobs/job.model';
import User from '../../features/users/user.model';
import * as userService from '../../features/users/user.service';
import { buildPermissionsForRoles } from '../../features/users/user.service';
import * as sockets from '../../sockets';
import * as presence from '../../sockets/presence';
import authenticate from '../middleware/authenticate';
import errorHandler from '../middleware/errorHandler';
import { sendSuccess } from './response';

const PASSWORD = 'correct-horse-battery';
const HASH = bcrypt.hashSync(PASSWORD, 4);

type Doc = Record<string, any>;
/** The "database": one record per user id. */
let store: Map<string, Doc>;
/** Every disconnectUser call: [userId, apps]. */
let disconnects: [string, string[] | undefined][];

const query = <T>(value: T) => {
  const p = Promise.resolve(value);
  return Object.assign(p, { select: () => query(value), lean: () => p });
};

/**
 * A loaded document: a copy of the stored record with `save()`. Like Mongoose,
 * `save()` writes only the fields this copy changed, and `$inc` adds to the
 * value stored at save time (not the one loaded), so racing saves behave as
 * they do against MongoDB.
 */
const asDoc = (id: string): Doc | null => {
  const rec = store.get(id);
  if (!rec) return null;
  const loaded: Doc = structuredClone(rec);
  const doc: Doc = structuredClone(rec);
  const incs: Record<string, number> = {};
  doc.markModified = () => undefined;
  doc.$inc = (path: string, n: number) => {
    incs[path] = (incs[path] ?? 0) + n;
    doc[path] = (doc[path] ?? 0) + n;
  };
  doc.toSafeObject = () => {
    const { passwordHash, refreshTokenAts, refreshTokenCrm, tokenVersion, ...safe } =
      doc;
    void passwordHash; void refreshTokenAts; void refreshTokenCrm; void tokenVersion;
    return { ...safe, _id: id };
  };
  doc.save = async () => {
    const current = store.get(id) ?? {};
    for (const [k, v] of Object.entries(doc)) {
      if (typeof v === 'function' || k in incs) continue;
      if (JSON.stringify(v) !== JSON.stringify(loaded[k])) {
        current[k] = structuredClone(v);
      }
    }
    for (const [k, n] of Object.entries(incs)) {
      current[k] = (current[k] ?? 0) + n;
      delete incs[k];
    }
    store.set(id, current);
    Object.assign(loaded, structuredClone(current));
    return doc;
  };
  return doc;
};

const addUser = (roles: string[], extra: Doc = {}): string => {
  const id = new mongoose.Types.ObjectId().toString();
  store.set(id, {
    _id: id,
    email: `${id}@example.invalid`,
    firstName: 'Test',
    lastName: 'User',
    roles,
    appAccess: roles.includes('va') ? ['crm'] : ['ats'],
    permissions: buildPermissionsForRoles(roles as never),
    isActive: true,
    passwordHash: HASH,
    refreshTokenAts: null,
    refreshTokenCrm: null,
    lastLoginAts: null,
    lastLoginCrm: null,
    candidateRef: null,
    clientRef: null,
    // No tokenVersion: like every user created before this change.
    ...extra,
  });
  return id;
};

let base = '';
let server: ReturnType<ReturnType<typeof express>['listen']>;

const app = express();
app.use(express.json());
app.use(cookieParser());
app.use('/auth', authRouter);
app.get('/me', authenticate, (req, res) => {
  sendSuccess(res, { roles: req.user!.roles }, 'ok', 200);
});
app.use(errorHandler);

async function call(
  method: string,
  path: string,
  opts: { token?: string; cookie?: string; body?: unknown } = {}
): Promise<{ status: number; json: any; setCookie: string | null }> {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (opts.token) headers.authorization = `Bearer ${opts.token}`;
  if (opts.cookie) headers.cookie = opts.cookie;
  const res = await fetch(base + path, {
    method,
    headers,
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
  });
  return {
    status: res.status,
    json: await res.json().catch(() => null),
    setCookie: res.headers.get('set-cookie'),
  };
}

/** Sign in like the frontend does; returns the access token and cookie. */
async function signIn(id: string, appName: 'ats' | 'crm' = 'ats') {
  const r = await call('POST', '/auth/login', {
    body: { email: store.get(id)!.email, password: PASSWORD, app: appName },
  });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  const cookie = r.setCookie!.split(';')[0];
  return { token: r.json.data.accessToken as string, cookie };
}

const refresh = (cookie: string, appName: 'ats' | 'crm' = 'ats') =>
  call('POST', `/auth/refresh-token?app=${appName}`, { cookie });

const me = (token: string) => call('GET', '/me', { token });

beforeEach(async () => {
  store = new Map();
  disconnects = [];
  mock.method(User, 'findById', (id: string) => query(asDoc(String(id))));
  mock.method(User, 'findOne', (filter: { email?: string }) => {
    const hit = [...store.values()].find(u => u.email === filter.email);
    return query(hit ? asDoc(hit._id) : null);
  });
  mock.method(User, 'updateOne', async (filter: Doc, update: Doc) => {
    const rec = store.get(String(filter._id));
    if (rec) Object.assign(rec, update.$set ?? {});
    return { acknowledged: true };
  });
  mock.method(activityLogService, 'createLog', async () => undefined);
  mock.method(presence, 'disconnectUser', (id: string, apps?: string[]) => {
    disconnects.push([id, apps]);
  });
  mock.method(sockets, 'safeEmitToAts', () => undefined);
  mock.method(sockets, 'emitToAts', () => undefined);
  if (!server) {
    server = app.listen(0);
    await new Promise(r => server.once('listening', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }
});

afterEach(() => mock.restoreAll());

test.after(() => server?.close());

describe('access tokens before this change', () => {
  test('a token without a version still works for a user without one', async () => {
    const id = addUser(['recruiter']);
    const old = jwt.sign(
      { _id: id, roles: ['recruiter'], appAccess: ['ats'], permissions: {} },
      env.JWT_ACCESS_SECRET
    );
    assert.equal((await me(old)).status, 200);
  });

  test('new tokens carry the version', async () => {
    const id = addUser(['recruiter'], { tokenVersion: 3 });
    const { token } = await signIn(id);
    assert.equal((jwt.decode(token) as Doc).tv, 3);
    assert.equal((await me(token)).status, 200);
  });

  test('the version is never sent to the browser', async () => {
    const id = addUser(['recruiter'], { tokenVersion: 3 });
    const r = await call('POST', '/auth/login', {
      body: { email: store.get(id)!.email, password: PASSWORD },
    });
    assert.equal(r.json.data.user.tokenVersion, undefined);
  });
});

describe('authenticate', () => {
  test('a token from an older version is refused with 401', async () => {
    const id = addUser(['recruiter'], { tokenVersion: 2 });
    const stale = jwt.sign({ _id: id, roles: [], tv: 1 }, env.JWT_ACCESS_SECRET);
    const r = await me(stale);
    assert.equal(r.status, 401);
    assert.equal(r.json.error?.code ?? r.json.code, 'AUTH_TOKEN_REVOKED');
  });

  test('a token for a deactivated user is refused', async () => {
    const id = addUser(['recruiter'], { isActive: false });
    const t = jwt.sign({ _id: id, roles: [], tv: 0 }, env.JWT_ACCESS_SECRET);
    assert.equal((await me(t)).status, 401);
  });

  test('a token for a deleted user is refused', async () => {
    const t = jwt.sign(
      { _id: new mongoose.Types.ObjectId().toString(), roles: [], tv: 0 },
      env.JWT_ACCESS_SECRET
    );
    assert.equal((await me(t)).status, 401);
  });

  test('a token with a malformed user id is refused, not a 500', async () => {
    const t = jwt.sign({ _id: 'not-an-id', roles: [] }, env.JWT_ACCESS_SECRET);
    assert.equal((await me(t)).status, 401);
    const t2 = jwt.sign({ _id: { $ne: null }, roles: [] }, env.JWT_ACCESS_SECRET);
    assert.equal((await me(t2)).status, 401);
  });
});

describe('logout', () => {
  test('ends the access token at once and the refresh cookie', async () => {
    const id = addUser(['recruiter']);
    const { token, cookie } = await signIn(id);
    assert.equal((await me(token)).status, 200);

    assert.equal((await call('POST', '/auth/logout?app=ats', { token })).status, 200);

    assert.equal((await me(token)).status, 401);
    assert.equal((await refresh(cookie)).status, 401);
    assert.deepEqual(disconnects, [[id, ['ats']]]);
  });

  test('signing out of the ATS keeps the CRM session going via its refresh', async () => {
    const id = addUser(['admin'], { appAccess: ['ats', 'crm'] });
    const ats = await signIn(id, 'ats');
    const crm = await signIn(id, 'crm');

    await call('POST', '/auth/logout?app=ats', { token: ats.token });

    // The CRM access token ends too, but the CRM refresh cookie still works,
    // so the CRM app quietly carries on with a new token.
    assert.equal((await me(crm.token)).status, 401);
    const r = await refresh(crm.cookie, 'crm');
    assert.equal(r.status, 200);
    assert.equal((await me(r.json.data.accessToken)).status, 200);
    // The ATS session is over.
    assert.equal((await refresh(ats.cookie, 'ats')).status, 401);
  });

  test('logout with no app closes both apps', async () => {
    const id = addUser(['admin'], { appAccess: ['ats', 'crm'] });
    const { token } = await signIn(id);
    await call('POST', '/auth/logout', { token });
    assert.deepEqual(disconnects, [[id, ['ats', 'crm']]]);
  });
});

describe('password change', () => {
  test('ends every session, including the one that changed it', async () => {
    const id = addUser(['recruiter']);
    const { token, cookie } = await signIn(id);
    const r = await call('POST', '/auth/change-password', {
      token,
      body: { currentPassword: PASSWORD, newPassword: 'another-long-one' },
    });
    assert.equal(r.status, 200);
    assert.equal((await me(token)).status, 401);
    assert.equal((await refresh(cookie)).status, 401);
    assert.equal(disconnects.length, 1);
  });

  test('a password reset ends existing sessions', async () => {
    const id = addUser(['recruiter']);
    const { token, cookie } = await signIn(id);
    store.get(id)!.passwordResetToken = 'reset-tok';
    store.get(id)!.passwordResetExpires = new Date(Date.now() + 60_000);
    mock.method(User, 'findOne', () => query(asDoc(id)));
    const r = await call('POST', '/auth/reset-password', {
      body: { token: 'reset-tok', password: 'brand-new-password' },
    });
    assert.equal(r.status, 200);
    assert.equal((await me(token)).status, 401);
    assert.equal((await refresh(cookie)).status, 401);
  });
});

describe('admin changes to a user', () => {
  test('deactivation ends the access token and the refresh cookie', async () => {
    const id = addUser(['recruiter']);
    const { token, cookie } = await signIn(id);
    await userService.updateUser(id, { isActive: false } as never);
    assert.equal((await me(token)).status, 401);
    assert.equal((await refresh(cookie)).status, 401);
    assert.deepEqual(disconnects, [[id, undefined]]);
  });

  test('a role change ends the old token, and refresh gives the new rights', async () => {
    const id = addUser(['recruiter']);
    const { token, cookie } = await signIn(id);
    await userService.updateUser(id, { roles: ['interviewer'] } as never);

    // The old token (which still says "recruiter") stops working at once ...
    assert.equal((await me(token)).status, 401);
    // ... and the frontend's automatic refresh gets one with the new role.
    const r = await refresh(cookie);
    assert.equal(r.status, 200);
    const fresh = await me(r.json.data.accessToken);
    assert.equal(fresh.status, 200);
    assert.deepEqual(fresh.json.data.roles, ['interviewer']);
    assert.deepEqual(disconnects, [[id, undefined]]);
  });

  test('saving the same roles again does not end the session', async () => {
    const id = addUser(['recruiter']);
    const { token } = await signIn(id);
    await userService.updateUser(id, { roles: ['recruiter'], phone: '1' } as never);
    assert.equal((await me(token)).status, 200);
    assert.equal(disconnects.length, 0);
  });

  test('a name change does not end the session', async () => {
    const id = addUser(['recruiter']);
    const { token } = await signIn(id);
    await userService.updateUser(id, { firstName: 'New' } as never);
    assert.equal((await me(token)).status, 200);
  });

  test('a permission change ends the old token; refresh keeps working', async () => {
    const id = addUser(['recruiter']);
    const { token, cookie } = await signIn(id);
    await userService.updatePermissions(id, {
      candidates: { read: false },
    } as never);
    assert.equal((await me(token)).status, 401);
    const r = await refresh(cookie);
    assert.equal(r.status, 200);
    const claims = jwt.decode(r.json.data.accessToken) as Doc;
    assert.equal(claims.permissions.candidates.read, false);
    assert.equal((await me(r.json.data.accessToken)).status, 200);
  });

  test('a permission save that changes nothing keeps the session', async () => {
    const id = addUser(['recruiter']);
    const { token } = await signIn(id);
    const same = store.get(id)!.permissions;
    await userService.updatePermissions(id, same as never);
    assert.equal((await me(token)).status, 200);
  });

  test('full edit-user permissions save ends the old token', async () => {
    const id = addUser(['recruiter']);
    const { token } = await signIn(id);
    await userService.updateUser(id, {
      permissions: buildPermissionsForRoles(['coordinator']),
    } as never);
    assert.equal((await me(token)).status, 401);
  });

  test('revoking CRM access ends the session', async () => {
    const id = addUser(['va']);
    const { token, cookie } = await signIn(id, 'crm');
    await userService.revokeCrmAccess(id);
    assert.equal((await me(token)).status, 401);
    assert.equal((await refresh(cookie, 'crm')).status, 401);
  });

  test('a same-roles save that resets extra permissions ends the session', async () => {
    // An interviewer who was given team.write on top of the role defaults.
    const perms = buildPermissionsForRoles(['interviewer']) as Doc;
    perms.team = { ...(perms.team ?? {}), write: true };
    const id = addUser(['interviewer'], { permissions: perms });
    const { token, cookie } = await signIn(id);
    // The Team edit screen always sends the roles, even for a phone edit.
    await userService.updateUser(id, { roles: ['interviewer'], phone: '1' } as never);
    assert.equal((await me(token)).status, 401);
    const r = await refresh(cookie);
    assert.equal(r.status, 200);
    const claims = jwt.decode(r.json.data.accessToken) as Doc;
    assert.notEqual(claims.permissions.team?.write, true);
  });

  test('logout + login racing a role change cannot keep the old role', async () => {
    const id = addUser(['recruiter']);
    // The admin's request loads the user first ...
    const stale = asDoc(id)!;
    // ... the user signs out and back in meanwhile ...
    const first = await signIn(id);
    await call('POST', '/auth/logout?app=ats', { token: first.token });
    const second = await signIn(id);
    assert.equal((await me(second.token)).status, 200);
    // ... and then the admin's role change is saved from the stale copy.
    const real = (User.findById as unknown as { mock: { mockImplementationOnce: Function } })
      .mock;
    real.mockImplementationOnce(() => query(stale));
    await userService.updateUser(id, { roles: ['interviewer'] } as never);
    // The new login carried the old role: it must not keep working.
    assert.equal((await me(second.token)).status, 401);
    const r = await refresh(second.cookie);
    assert.equal(r.status, 200);
    assert.deepEqual((jwt.decode(r.json.data.accessToken) as Doc).roles, ['interviewer']);
  });

  test('deleting a client raises the version of its logins in the database', async () => {
    const clientId = new mongoose.Types.ObjectId().toString();
    const loginId = addUser(['client'], { clientRef: clientId });
    mock.method(Client, 'findById', () => query({ _id: clientId }));
    mock.method(Client, 'findByIdAndDelete', () => query(null));
    mock.method(Job, 'countDocuments', () => query(0));
    mock.method(Assignment, 'countDocuments', () => query(0));
    mock.method(User, 'find', () => query([{ _id: loginId }]));
    let update: Doc | null = null;
    mock.method(User, 'updateMany', (_f: Doc, u: Doc) => {
      update = u;
      return query({ acknowledged: true });
    });
    await clientService.deleteClient(clientId);
    assert.deepEqual(update!.$inc, { tokenVersion: 1 });
    assert.equal(update!.$set.isActive, false);
    assert.deepEqual(disconnects, [[loginId, undefined]]);
  });
});

describe('undo script', () => {
  test('dry run counts and changes nothing; apply removes the field', async () => {
    const { removeTokenVersion } = await import(
      '../../scripts/remove-token-version'
    );
    const docs: Doc[] = [{ tokenVersion: 2 }, { tokenVersion: 0 }, {}];
    const users = {
      countDocuments: async (f: Doc) => {
        assert.deepEqual(f, { tokenVersion: { $exists: true } });
        return docs.filter(d => 'tokenVersion' in d).length;
      },
      updateMany: async (f: Doc, u: Doc) => {
        assert.deepEqual(f, { tokenVersion: { $exists: true } });
        assert.deepEqual(u, { $unset: { tokenVersion: '' } });
        let n = 0;
        for (const d of docs) if ('tokenVersion' in d) { delete d.tokenVersion; n++; }
        return { modifiedCount: n };
      },
    };
    assert.deepEqual(await removeTokenVersion(users, false), { found: 2, changed: 0 });
    assert.equal(docs.filter(d => 'tokenVersion' in d).length, 2);
    assert.deepEqual(await removeTokenVersion(users, true), { found: 2, changed: 2 });
    assert.equal(docs.filter(d => 'tokenVersion' in d).length, 0);
    // Safe to run again.
    assert.deepEqual(await removeTokenVersion(users, true), { found: 0, changed: 0 });
  });
});
