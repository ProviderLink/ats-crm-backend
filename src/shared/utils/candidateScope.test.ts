/*
 * Restricted users (interviewers) only see the candidates they are assigned to
 * through an interview. These tests run the real routers over HTTP; the
 * database calls are replaced with in-memory stand-ins, so no MongoDB is
 * needed.
 */
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, mock, test } from 'node:test';
import type { AddressInfo } from 'node:net';

const ENV: Record<string, string> = {
  PORT: '0',
  NODE_ENV: 'test',
  MONGODB_URI: 'mongodb://127.0.0.1:1/unused',
  JWT_ACCESS_SECRET: 'scope-test-access',
  JWT_REFRESH_SECRET: 'scope-test-refresh',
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

/* eslint-disable @typescript-eslint/no-var-requires */
import express from 'express';
import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';
import Interview from '../../features/interviews/interview.model';
import Application from '../../features/applications/application.model';
import Candidate from '../../features/candidates/candidate.model';
import * as candidateService from '../../features/candidates/candidate.service';
import * as applicationService from '../../features/applications/application.service';
import * as interviewService from '../../features/interviews/interview.service';
import * as scorecardService from '../../features/interview-scorecards/interview-scorecard.service';
import * as tableCache from '../../features/candidates/candidate.table.cache';
import {
  computeTable,
  type TableData,
} from '../../features/candidates/candidate.table.service';
import candidateRouter from '../../features/candidates/candidate.routes';
import applicationRouter from '../../features/applications/application.routes';
import interviewRouter from '../../features/interviews/interview.routes';
import scorecardRouter from '../../features/interview-scorecards/interview-scorecard.routes';
import activityLogRouter from '../../features/activity-logs/activityLog.routes';
import * as activityLogService from '../../features/activity-logs/activityLog.service';
import { buildPermissionsForRoles } from '../../features/users/user.service';
import type { UserRole } from '../../features/users/user.types';
import errorHandler from '../middleware/errorHandler';
import * as sessionRevocation from './sessionRevocation';
import {
  inScope,
  isCandidateScoped,
  limitToScope,
} from './candidateScope';

const oid = () => new mongoose.Types.ObjectId().toString();

const INTERVIEWER_ID = oid();
const ASSIGNED = oid(); // candidate on one of the interviewer's interviews
const OTHER = oid(); // candidate the interviewer has nothing to do with

const token = (roles: UserRole[], _id = oid()) =>
  jwt.sign(
    {
      _id,
      roles,
      appAccess: ['ats'],
      permissions: buildPermissionsForRoles(roles),
    },
    ENV.JWT_ACCESS_SECRET
  );

const T = {
  interviewer: token(['interviewer'], INTERVIEWER_ID),
  recruiter: token(['recruiter']),
  admin: token(['admin']),
  hiringManager: token(['hiring_manager']),
  coordinator: token(['coordinator']),
  // Holds the interviewer role AND a managing role: not restricted.
  interviewerRecruiter: token(['interviewer', 'recruiter']),
};

let base = '';
let server: ReturnType<ReturnType<typeof express>['listen']>;

async function call(
  method: string,
  path: string,
  tok: string,
  body?: unknown
): Promise<{ status: number; json: any }> {
  const res = await fetch(base + path, {
    method,
    headers: {
      authorization: `Bearer ${tok}`,
      'content-type': 'application/json',
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = text;
  }
  return { status: res.status, json };
}

/** `Model.findById(...)` returns a query: awaitable, with `.select()`. */
const query = <T>(value: T) => {
  const p = Promise.resolve(value);
  return Object.assign(p, { select: () => p, lean: () => p });
};

const page = <K extends string>(key: K, items: unknown[]) =>
  ({ [key]: items, total: items.length, page: 1, limit: 20, totalPages: 1 }) as any;

let interviewDistinctCalls = 0;

beforeEach(() => {
  interviewDistinctCalls = 0;
  // Every test token belongs to a live session.
  mock.method(sessionRevocation, 'getSessionState', async () => ({
    tokenVersion: 0,
    isActive: true,
  }));
  // The interviewer sits on one interview, with candidate ASSIGNED.
  mock.method(Interview, 'distinct', (field: string, filter: any) => {
    interviewDistinctCalls++;
    assert.equal(field, 'candidateId');
    // Cancelled interviews do not grant access.
    assert.deepEqual(filter.status, { $ne: 'cancelled' });
    const who = String(filter.interviewerIds);
    return query(who === INTERVIEWER_ID ? [new mongoose.Types.ObjectId(ASSIGNED)] : []);
  });
});

afterEach(() => mock.restoreAll());

test('setup: start a server with the real routers', async () => {
  const app = express();
  app.use(express.json());
  app.use('/candidates', candidateRouter);
  app.use('/applications', applicationRouter);
  app.use('/interviews', interviewRouter);
  app.use('/scorecards', scorecardRouter);
  app.use('/activity-logs', activityLogRouter);
  app.use(errorHandler);
  server = app.listen(0);
  await new Promise(r => server.once('listening', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

describe('who is restricted', () => {
  test('only users without an admin/hiring manager/recruiter/coordinator role', () => {
    const u = (roles: string[]) => ({ _id: oid(), roles });
    assert.equal(isCandidateScoped(u(['interviewer'])), true);
    assert.equal(isCandidateScoped(u([])), true);
    assert.equal(isCandidateScoped(u(['account_manager'])), true);
    for (const r of ['admin', 'hiring_manager', 'recruiter', 'coordinator']) {
      assert.equal(isCandidateScoped(u([r])), false, r);
      assert.equal(isCandidateScoped(u(['interviewer', r])), false, r);
    }
  });

  test('limitToScope and inScope', () => {
    assert.equal(limitToScope(undefined, undefined), undefined);
    assert.deepEqual(limitToScope(['a'], undefined), ['a']);
    assert.deepEqual(limitToScope(undefined, ['a', 'b']), ['a', 'b']);
    assert.deepEqual(limitToScope(['a', 'c'], ['a', 'b']), ['a']);
    assert.deepEqual(limitToScope(['c'], []), []);
    assert.equal(inScope(undefined, 'x'), true);
    assert.equal(inScope(['x'], 'x'), true);
    assert.equal(inScope(['x'], 'y'), false);
    assert.equal(inScope(['x'], null), false);
    assert.equal(inScope([], 'x'), false);
  });
});

describe('candidate list and search', () => {
  test('interviewer list is limited to assigned candidates', async () => {
    const seen: any[] = [];
    mock.method(candidateService, 'getAllCandidates', async (f: any) => {
      seen.push(f);
      return { candidates: [], total: 0, page: 1, limit: 20, totalPages: 0 };
    });
    let r = await call('GET', '/candidates?search=alex', T.interviewer);
    assert.equal(r.status, 200);
    assert.deepEqual(seen[0].ids, [ASSIGNED]);
    assert.equal(seen[0].search, 'alex');

    // Asking for other ids by name does not widen the scope.
    r = await call('GET', `/candidates?ids=${OTHER},${ASSIGNED}`, T.interviewer);
    assert.equal(r.status, 200);
    assert.deepEqual(seen[1].ids, [ASSIGNED]);

    r = await call('GET', `/candidates?ids=${OTHER}`, T.interviewer);
    assert.deepEqual(seen[2].ids, []);
  });

  test('an interviewer with no interviews sees nobody', async () => {
    const seen: any[] = [];
    mock.method(candidateService, 'getAllCandidates', async (f: any) => {
      seen.push(f);
      return { candidates: [], total: 0, page: 1, limit: 20, totalPages: 0 };
    });
    const r = await call('GET', '/candidates', token(['interviewer']));
    assert.equal(r.status, 200);
    assert.deepEqual(seen[0].ids, []);
  });

  test('admin, recruiter, hiring manager and coordinator lists are unchanged', async () => {
    const seen: any[] = [];
    mock.method(candidateService, 'getAllCandidates', async (f: any) => {
      seen.push(f);
      return { candidates: [], total: 0, page: 1, limit: 20, totalPages: 0 };
    });
    for (const t of [T.admin, T.recruiter, T.hiringManager, T.coordinator, T.interviewerRecruiter]) {
      const r = await call('GET', `/candidates?ids=${OTHER}`, t);
      assert.equal(r.status, 200);
    }
    for (const f of seen) assert.deepEqual(f.ids, [OTHER]);
    seen.length = 0;
    await call('GET', '/candidates', T.recruiter);
    assert.equal(seen[0].ids, undefined);
    // No scope lookup for unrestricted users.
    assert.equal(interviewDistinctCalls, 0);
  });
});

describe('candidate table (Candidates page)', () => {
  const cand = (id: string, extra: Record<string, unknown> = {}) => ({
    _id: id,
    firstName: 'F' + id.slice(-3),
    lastName: 'L',
    email: id + '@x.test',
    phone: '',
    status: 'pending',
    inTalentPool: false,
    appliedJobId: null,
    createdAt: 1,
    score: 0,
    skills: [],
    role: null,
    ...extra,
  });
  const data = (): TableData => {
    const a = cand(ASSIGNED, { status: 'approved' });
    const o = cand(OTHER, { status: 'approved' });
    const p = cand(oid());
    return {
      candidates: [a, o, p] as any,
      rows: new Map([a, o, p].map(c => [c._id, c as any])),
      apps: [
        { candidateId: OTHER, jobId: 'j1', phase: 'approved' },
        { candidateId: ASSIGNED, jobId: 'j1', phase: 'approved' },
      ],
      jobs: new Map([['j1', { title: 'Job', clientId: 'c1' }]]),
      clientNames: new Map([['c1', 'Client']]),
    } as TableData;
  };
  const q = { tab: 'approved' as const, sort: 'newest' as const, page: 1, limit: 20 };

  test('rows and tab counts only include allowed ids', () => {
    const all = computeTable(data(), q);
    assert.equal(all.ids.length, 2);
    assert.equal(all.counts.pending, 1);
    const scoped = computeTable(data(), { ...q, allowedIds: [ASSIGNED] });
    assert.deepEqual(scoped.ids, [ASSIGNED]);
    assert.deepEqual(scoped.counts, { pending: 0, approved: 1, hired: 0 });
    const none = computeTable(data(), { ...q, allowedIds: [] });
    assert.deepEqual(none.ids, []);
    assert.deepEqual(none.counts, { pending: 0, approved: 0, hired: 0 });
  });

  test('a scoped row matches the same tab rules as the full table', () => {
    // OTHER holds the only "approved" application in its own right; the scoped
    // view must not switch to the no-application fallback just because the
    // interviewer cannot see OTHER.
    const d = data();
    d.apps = [{ candidateId: OTHER, jobId: 'j1', phase: 'approved' }];
    const full = computeTable(d, q);
    const scoped = computeTable(d, { ...q, allowedIds: [ASSIGNED] });
    assert.deepEqual(
      scoped.ids,
      full.ids.filter(id => id === ASSIGNED)
    );
  });

  test('GET /table and /table/ids pass the scope for interviewers only', async () => {
    mock.method(tableCache, 'getCachedTableData', async () => data());
    let r = await call('GET', '/candidates/table?tab=approved', T.interviewer);
    assert.equal(r.status, 200);
    assert.deepEqual(r.json.data.map((c: any) => c._id), [ASSIGNED]);
    assert.equal(r.json.meta?.total ?? r.json.total ?? 1, 1);

    r = await call('GET', '/candidates/table/ids?tab=approved', T.interviewer);
    assert.deepEqual(r.json.data, [ASSIGNED]);

    r = await call('GET', '/candidates/table?tab=approved', T.recruiter);
    assert.equal(r.json.data.length, 2);
  });
});

describe('candidate detail and files', () => {
  test('interviewer gets 404 for an unassigned candidate, 200 for an assigned one', async () => {
    mock.method(candidateService, 'getCandidateById', async (id: string) => ({
      _id: id,
      firstName: 'X',
      eligibilityStatus: 'eligible',
    }));
    let r = await call('GET', `/candidates/${OTHER}`, T.interviewer);
    assert.equal(r.status, 404);
    assert.equal(r.json.error.code, 'CANDIDATE_NOT_FOUND');
    r = await call('GET', `/candidates/${ASSIGNED}`, T.interviewer);
    assert.equal(r.status, 200);
    r = await call('GET', `/candidates/${OTHER}`, T.recruiter);
    assert.equal(r.status, 200);
  });

  test('resume and portfolio of an unassigned candidate are 404 before any lookup', async () => {
    const findById = mock.method(Candidate, 'findById', () => query(null));
    for (const kind of ['resume', 'portfolio']) {
      const r = await call('GET', `/candidates/${OTHER}/files/${kind}`, T.interviewer);
      assert.equal(r.status, 404);
      assert.equal(r.json.error.code, 'CANDIDATE_NOT_FOUND');
    }
    assert.equal(findById.mock.callCount(), 0);
    // Assigned candidate gets as far as the lookup (null → 404 not found).
    await call('GET', `/candidates/${ASSIGNED}/files/resume`, T.interviewer);
    assert.equal(findById.mock.callCount(), 1);
    // Recruiter is not limited.
    await call('GET', `/candidates/${OTHER}/files/resume`, T.recruiter);
    assert.equal(findById.mock.callCount(), 2);
  });
});

describe('applications', () => {
  test('list and counts are limited for interviewers only', async () => {
    const seen: any[] = [];
    mock.method(applicationService, 'getAllApplications', async (f: any) => {
      seen.push(f);
      return page('applications', []);
    });
    const counts: any[] = [];
    mock.method(applicationService, 'getCandidateCountsByJob', async (ids: any) => {
      counts.push(ids);
      return {};
    });
    await call('GET', '/applications', T.interviewer);
    await call('GET', '/applications', T.recruiter);
    await call('GET', '/applications/counts-by-job', T.interviewer);
    await call('GET', '/applications/counts-by-job', T.admin);
    assert.deepEqual(seen[0].candidateIds, [ASSIGNED]);
    assert.equal(seen[1].candidateIds, undefined);
    assert.deepEqual(counts, [[ASSIGNED], undefined]);
  });

  test('detail of another candidate application is 404', async () => {
    mock.method(applicationService, 'getApplicationById', async (id: string) => ({
      _id: id,
      candidateId: id === 'a1aaaaaaaaaaaaaaaaaaaaaa' ? ASSIGNED : OTHER,
    }));
    let r = await call('GET', '/applications/b1bbbbbbbbbbbbbbbbbbbbbb', T.interviewer);
    assert.equal(r.status, 404);
    assert.equal(r.json.error.code, 'APPLICATION_NOT_FOUND');
    r = await call('GET', '/applications/a1aaaaaaaaaaaaaaaaaaaaaa', T.interviewer);
    assert.equal(r.status, 200);
    r = await call('GET', '/applications/b1bbbbbbbbbbbbbbbbbbbbbb', T.recruiter);
    assert.equal(r.status, 200);
  });

  test('the list query keeps a candidateId filter inside the scope', async () => {
    const queries: any[] = [];
    const chain = { sort: () => chain, skip: () => chain, limit: async () => [] };
    mock.method(Application, 'find', (q: any) => {
      queries.push(q);
      return chain;
    });
    mock.method(Application, 'countDocuments', async () => 0);
    await applicationService.getAllApplications({ candidateIds: [ASSIGNED], page: 91 });
    await applicationService.getAllApplications({ candidateIds: [ASSIGNED], candidateId: OTHER, page: 92 });
    await applicationService.getAllApplications({ candidateIds: [ASSIGNED], candidateId: ASSIGNED, page: 93 });
    await applicationService.getAllApplications({ candidateId: OTHER, page: 94 });
    assert.deepEqual(queries[0].candidateId, { $in: [ASSIGNED] });
    assert.deepEqual(queries[1].candidateId, { $in: [] });
    assert.equal(queries[2].candidateId, ASSIGNED);
    assert.equal(queries[3].candidateId, OTHER);
  });
});

describe('interviews', () => {
  test('list (flat and per application) is limited for interviewers only', async () => {
    const seen: any[] = [];
    mock.method(interviewService, 'getAllInterviews', async (f: any) => {
      seen.push(f);
      return page('interviews', []);
    });
    await call('GET', '/interviews', T.interviewer);
    await call('GET', '/applications/a1aaaaaaaaaaaaaaaaaaaaaa/interviews', T.interviewer);
    await call('GET', '/interviews', T.coordinator);
    assert.deepEqual(seen[0].candidateIds, [ASSIGNED]);
    assert.deepEqual(seen[1].candidateIds, [ASSIGNED]);
    assert.equal(seen[2].candidateIds, undefined);
  });

  test('detail of another candidate interview is 404 (flat and nested)', async () => {
    mock.method(interviewService, 'getInterviewById', async (id: string) => ({
      _id: id,
      candidateId: id.startsWith('a') ? ASSIGNED : OTHER,
      interviewerIds: [],
    }));
    for (const p of ['/interviews/', '/applications/c1cccccccccccccccccccccc/interviews/']) {
      let r = await call('GET', p + 'b1bbbbbbbbbbbbbbbbbbbbbb', T.interviewer);
      assert.equal(r.status, 404, p);
      assert.equal(r.json.error.code, 'INTERVIEW_NOT_FOUND');
      r = await call('GET', p + 'a1aaaaaaaaaaaaaaaaaaaaaa', T.interviewer);
      assert.equal(r.status, 200, p);
      r = await call('GET', p + 'b1bbbbbbbbbbbbbbbbbbbbbb', T.recruiter);
      assert.equal(r.status, 200, p);
    }
  });

  test('an interviewer cannot schedule themselves onto an unassigned candidate', async () => {
    const created: any[] = [];
    mock.method(interviewService, 'createInterview', async (input: any) => {
      created.push(input);
      return { _id: oid(), ...input };
    });
    mock.method(Application, 'findById', (id: string) =>
      query({
        _id: id,
        candidateId: new mongoose.Types.ObjectId(id.startsWith('a') ? ASSIGNED : OTHER),
        jobId: new mongoose.Types.ObjectId(),
        clientId: new mongoose.Types.ObjectId(),
      })
    );
    const body = (applicationId: string, candidateId: string) => ({
      applicationId,
      candidateId,
      jobId: oid(),
      clientId: oid(),
      title: 'Screen',
      type: 'phone_call',
      scheduledAt: new Date(Date.now() + 86_400_000).toISOString(),
      interviewerIds: [INTERVIEWER_ID],
    });
    const nested = { title: 'Screen', type: 'phone_call', scheduledAt: new Date(Date.now() + 86_400_000).toISOString(), interviewerIds: [INTERVIEWER_ID] };

    // Flat route: unassigned candidate, or an assigned candidateId paired with
    // someone else's application, is refused.
    let r = await call('POST', '/interviews', T.interviewer, body('b1bbbbbbbbbbbbbbbbbbbbbb', OTHER));
    assert.equal(r.status, 404);
    r = await call('POST', '/interviews', T.interviewer, body('b1bbbbbbbbbbbbbbbbbbbbbb', ASSIGNED));
    assert.equal(r.status, 404);
    // Nested route: application of an unassigned candidate.
    r = await call('POST', '/applications/b1bbbbbbbbbbbbbbbbbbbbbb/interviews', T.interviewer, nested);
    assert.equal(r.status, 404);
    assert.equal(r.json.error.code, 'APPLICATION_NOT_FOUND');
    assert.equal(created.length, 0);

    // An application that does not exist is refused too.
    mock.method(Application, 'findById', (id: string) =>
      query(
        id.startsWith('a')
          ? { _id: id, candidateId: new mongoose.Types.ObjectId(ASSIGNED), jobId: new mongoose.Types.ObjectId(), clientId: new mongoose.Types.ObjectId() }
          : null
      )
    );
    r = await call('POST', '/interviews', T.interviewer, body(oid().replace(/^./, 'f'), ASSIGNED));
    assert.equal(r.status, 404);
    assert.equal(r.json.error.code, 'APPLICATION_NOT_FOUND');
    r = await call('POST', '/interviews', T.interviewer, body('a1aaaaaaaaaaaaaaaaaaaaaa', ASSIGNED));
    assert.equal(r.status, 201);
    assert.equal(created.length, 1);
    created.length = 0;

    // Assigned candidate: allowed (follow-up interview).
    r = await call('POST', '/applications/a1aaaaaaaaaaaaaaaaaaaaaa/interviews', T.interviewer, nested);
    assert.equal(r.status, 201);
    // Recruiter: unchanged.
    r = await call('POST', '/interviews', T.recruiter, body('b1bbbbbbbbbbbbbbbbbbbbbb', OTHER));
    assert.equal(r.status, 201);
    assert.equal(created.length, 2);
  });

  test('the list query keeps a candidateId filter inside the scope', async () => {
    const queries: any[] = [];
    const chain = { sort: () => chain, skip: () => chain, limit: async () => [] };
    mock.method(Interview, 'find', (q: any) => {
      queries.push(q);
      return chain;
    });
    mock.method(Interview, 'countDocuments', async () => 0);
    await interviewService.getAllInterviews({ candidateIds: [ASSIGNED], page: 81 });
    await interviewService.getAllInterviews({ candidateIds: [ASSIGNED], candidateId: OTHER, page: 82 });
    await interviewService.getAllInterviews({ candidateIds: [ASSIGNED], candidateId: ASSIGNED, page: 83 });
    assert.deepEqual(queries[0].candidateId, { $in: [ASSIGNED] });
    assert.deepEqual(queries[1].candidateId, { $in: [] });
    assert.equal(queries[2].candidateId, ASSIGNED);
  });
});

describe('interview scorecards', () => {
  test('list and detail of an unassigned candidate are 404', async () => {
    mock.method(scorecardService, 'getScorecardsByCandidate', async () => page('scorecards', []));
    mock.method(scorecardService, 'getScorecardById', async (id: string) => ({
      _id: id,
      candidateId: id.startsWith('a') ? ASSIGNED : OTHER,
      interviewerId: INTERVIEWER_ID,
      createdBy: INTERVIEWER_ID,
    }));
    let r = await call('GET', `/scorecards?candidateId=${OTHER}`, T.interviewer);
    assert.equal(r.status, 404);
    r = await call('GET', `/scorecards?candidateId=${ASSIGNED}`, T.interviewer);
    assert.equal(r.status, 200);
    r = await call('GET', `/scorecards?candidateId=${OTHER}`, T.recruiter);
    assert.equal(r.status, 200);

    r = await call('GET', '/scorecards/b1bbbbbbbbbbbbbbbbbbbbbb', T.interviewer);
    assert.equal(r.status, 404);
    assert.equal(r.json.error.code, 'INTERVIEW_SCORECARD_NOT_FOUND');
    r = await call('GET', '/scorecards/a1aaaaaaaaaaaaaaaaaaaaaa', T.interviewer);
    assert.equal(r.status, 200);
    r = await call('GET', '/scorecards/b1bbbbbbbbbbbbbbbbbbbbbb', T.admin);
    assert.equal(r.status, 200);
  });

  test('an interviewer cannot create a scorecard for an unassigned candidate', async () => {
    const created: any[] = [];
    mock.method(scorecardService, 'createScorecard', async (input: any) => {
      created.push(input);
      return { _id: oid(), ...input };
    });
    const card = (candidateId: string) => ({
      candidateId,
      jobId: oid(),
      interviewDate: new Date().toISOString(),
      commEnglishDiction: 3,
      commEnglishComprehension: 3,
      experienceRating: 3,
      profPreparedOnTime: true,
      profAppearanceDemeanor: true,
      profAttitudeReliability: true,
      profInterestInPosition: true,
      professionalismRating: 3,
      techInternetSpeed: true,
      techHeadsetNoiseCancelling: true,
      techTwoScreens: true,
      techBackupInternet: true,
      techBackupGenerator: true,
      technologyRating: 3,
      availUsHours: true,
      availCompensationAcceptable: true,
      availStartAvailability: true,
      availOverallFit: true,
      availabilityRating: 3,
      finalRecommendation: 'recommend',
    });
    let r = await call('POST', '/scorecards', T.interviewer, card(OTHER));
    assert.equal(r.status, 404);
    assert.equal(created.length, 0);
    r = await call('POST', '/scorecards', T.interviewer, card(ASSIGNED));
    assert.equal(r.status, 201);
    r = await call('POST', '/scorecards', T.recruiter, card(OTHER));
    assert.equal(r.status, 201);
  });
});

describe('per-record activity history', () => {
  const APP_A = 'a1aaaaaaaaaaaaaaaaaaaaaa'; // application of ASSIGNED
  const APP_B = 'b1bbbbbbbbbbbbbbbbbbbbbb'; // application of OTHER
  const INT_A = 'a2aaaaaaaaaaaaaaaaaaaaaa'; // interview of ASSIGNED
  const INT_B = 'b2bbbbbbbbbbbbbbbbbbbbbb'; // interview of OTHER

  beforeEach(() => {
    const owner = (id: string) =>
      id === APP_A || id === INT_A ? ASSIGNED : id === APP_B || id === INT_B ? OTHER : null;
    const find = (id: string) =>
      query(owner(id) ? { _id: id, candidateId: new mongoose.Types.ObjectId(owner(id)!) } : null);
    mock.method(Application, 'findById', find);
    mock.method(Interview, 'findById', find);
  });

  test('an interviewer gets 404 for an unassigned candidate, application or interview', async () => {
    const served: any[] = [];
    mock.method(activityLogService, 'getResourceLogs', async (...a: any[]) => {
      served.push(a);
      return { logs: [], total: 0, page: 1, limit: 20, totalPages: 0 };
    });
    const made = oid();
    for (const [type, id] of [
      ['candidate', OTHER],
      ['application', APP_B],
      ['interview', INT_B],
      ['candidate', made],
      ['application', made],
      ['interview', made],
      ['candidate', 'not-an-id'],
    ]) {
      const r = await call('GET', `/activity-logs/${type}/${id}?includeRelated=true`, T.interviewer);
      assert.equal(r.status, 404, `${type} ${id}`);
      assert.equal(r.json.error.code, 'RESOURCE_NOT_FOUND');
    }
    // Unassigned and made-up ids answer exactly the same.
    const a = await call('GET', `/activity-logs/candidate/${OTHER}`, T.interviewer);
    const b = await call('GET', `/activity-logs/candidate/${made}`, T.interviewer);
    assert.deepEqual(a.json, b.json);
    assert.equal(served.length, 0);

    for (const [type, id] of [
      ['candidate', ASSIGNED],
      ['application', APP_A],
      ['interview', INT_A],
    ]) {
      const r = await call('GET', `/activity-logs/${type}/${id}?includeRelated=true`, T.interviewer);
      assert.equal(r.status, 200, `${type} ${id}`);
    }
    assert.equal(served.length, 3);
  });

  test('holding activityLogs.read does not let a restricted user round it', async () => {
    mock.method(activityLogService, 'getResourceLogs', async () => page('logs', []));
    const tok = jwt.sign(
      {
        _id: INTERVIEWER_ID,
        roles: ['interviewer', 'account_manager'],
        appAccess: ['ats', 'crm'],
        permissions: buildPermissionsForRoles(['interviewer', 'account_manager']),
      },
      ENV.JWT_ACCESS_SECRET
    );
    let r = await call('GET', `/activity-logs/candidate/${OTHER}`, tok);
    assert.equal(r.status, 404);
    r = await call('GET', `/activity-logs/candidate/${ASSIGNED}`, tok);
    assert.equal(r.status, 200);
  });

  test('admin, recruiter, hiring manager and coordinator are unchanged', async () => {
    mock.method(activityLogService, 'getResourceLogs', async () => page('logs', []));
    for (const t of [T.admin, T.recruiter, T.hiringManager, T.coordinator, T.interviewerRecruiter]) {
      for (const [type, id] of [
        ['candidate', OTHER],
        ['application', APP_B],
        ['interview', INT_B],
      ]) {
        const r = await call('GET', `/activity-logs/${type}/${id}`, t);
        assert.equal(r.status, 200, `${type}`);
      }
    }
    assert.equal(interviewDistinctCalls, 0);
  });
});

describe('acting on someone else\'s interview', () => {
  test('edit, cancel and feedback answer 404 like a made-up id', async () => {
    mock.method(interviewService, 'getInterviewById', async (id: string) => ({
      _id: id,
      candidateId: ASSIGNED,
      interviewerIds: id.startsWith('a') ? [INTERVIEWER_ID] : [oid()],
    }));
    const upd = mock.method(interviewService, 'updateInterview', async (id: string) => ({ _id: id }));
    const fb = mock.method(interviewService, 'submitFeedback', async (id: string) => ({ _id: id }));
    const other = 'b1bbbbbbbbbbbbbbbbbbbbbb';
    let r = await call('PATCH', `/interviews/${other}`, T.interviewer, { title: 'x' });
    assert.equal(r.status, 404);
    assert.equal(r.json.error.code, 'INTERVIEW_NOT_FOUND');
    r = await call('DELETE', `/interviews/${other}`, T.interviewer);
    assert.equal(r.status, 404);
    r = await call('POST', `/interviews/${other}/feedback`, T.interviewer, {
      rating: 4,
      notes: 'n',
      recommendation: 'yes',
    });
    assert.equal(r.status, 404);
    assert.equal(upd.mock.callCount() + fb.mock.callCount(), 0);

    r = await call('PATCH', '/interviews/a1aaaaaaaaaaaaaaaaaaaaaa', T.interviewer, { title: 'x' });
    assert.equal(r.status, 200);
    r = await call('POST', '/interviews/a1aaaaaaaaaaaaaaaaaaaaaa/feedback', T.interviewer, {
      rating: 4,
      notes: 'n',
      recommendation: 'yes',
    });
    assert.equal(r.status, 201);
    // A recruiter's request still reaches the service as before.
    r = await call('POST', `/interviews/${other}/feedback`, T.recruiter, {
      rating: 4,
      notes: 'n',
      recommendation: 'yes',
    });
    assert.equal(r.status, 201);
  });
});

test('teardown', async () => {
  await new Promise(r => server.close(r));
});
