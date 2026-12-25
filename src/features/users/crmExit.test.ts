import assert from 'node:assert/strict';
import { afterEach, describe, it, mock } from 'node:test';

// The modules under test read the settings on import; none of this is used.
for (const key of [
  'PORT', 'NODE_ENV', 'MONGODB_URI', 'JWT_ACCESS_SECRET', 'JWT_REFRESH_SECRET',
  'JWT_ACCESS_EXPIRES', 'JWT_REFRESH_EXPIRES', 'CLOUDINARY_CLOUD_NAME',
  'CLOUDINARY_API_KEY', 'CLOUDINARY_API_SECRET', 'RESEND_API_KEY',
  'RESEND_WEBHOOK_SECRET', 'ANTHROPIC_API_KEY', 'OPENAI_API_KEY',
  'ZOOM_ACCOUNT_ID', 'ZOOM_CLIENT_ID', 'ZOOM_CLIENT_SECRET', 'COMPANY_TIMEZONE',
  'COMPANY_EMAIL', 'COMPANY_NAME', 'ATS_FRONTEND_URL', 'CRM_FRONTEND_URL',
]) {
  process.env[key] ??= 'test';
}

/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-require-imports */
const mongoose = require('mongoose');
const Assignment = require('../assignments/assignment.model').default;
const SurveyReminder = require('../survey-reminders/surveyReminder.model').default;
const activityLog = require('../activity-logs/activityLog.model').default;
const User = require('./user.model').default;
const { closeCrmForClient, closeCrmForVa } = require('./crmExit');

const id = () => new mongoose.Types.ObjectId();
const DAY = 24 * 60 * 60 * 1000;

function login(roles: string[]) {
  const doc = User.hydrate({
    _id: id(),
    firstName: 'A',
    lastName: 'B',
    email: 'a@example.com',
    roles,
    appAccess: ['crm'],
    isActive: true,
    inviteToken: 'unused-invite',
    inviteTokenExpires: new Date(Date.now() + DAY),
    refreshTokenCrm: 'session',
  });
  mock.method(doc, 'save', async () => doc);
  return doc;
}

function assignment(status: string, endDate: Date | null = null) {
  const doc = Assignment.hydrate({
    _id: id(),
    candidateId: id(),
    clientId: id(),
    accountManagerId: id(),
    serviceType: 'x',
    status,
    startDate: new Date('2026-12-01T12:00:00Z'),
    endDate,
  });
  mock.method(doc, 'save', async () => doc);
  return doc;
}

function setUp(logins: any[], assignments: any[]) {
  mock.method(User, 'find', () => ({ select: async () => logins }));
  mock.method(User, 'findById', async (wanted: string) =>
    logins.find(l => String(l._id) === wanted)
  );
  mock.method(Assignment, 'find', async (q: any) => {
    const allowed = q.status.$in ?? [q.status];
    return assignments.filter(a => allowed.includes(a.status));
  });
  mock.method(activityLog, 'create', async () => ({}));
  return mock.method(SurveyReminder, 'updateMany', async () => ({}));
}

afterEach(() => mock.restoreAll());

describe('closeCrmForVa', () => {
  it('turns the login off, including an unused invite', async () => {
    const va = login(['va']);
    setUp([va], []);
    await closeCrmForVa(String(id()), String(id()));
    assert.equal(va.isActive, false);
    assert.equal(va.appAccess.includes('crm'), false);
    assert.equal(va.inviteToken, null);
    assert.equal(va.refreshTokenCrm, null);
  });

  it('leaves an account that is also a team account on', async () => {
    const both = login(['va', 'recruiter']);
    setUp([both], []);
    await closeCrmForVa(String(id()), null);
    assert.equal(both.isActive, true);
  });

  it('ends open assignments today and closes their check-ins', async () => {
    const past = new Date(Date.now() - 5 * DAY);
    const active = assignment('active', new Date(Date.now() + 30 * DAY));
    const held = assignment('on_hold', past);
    const checkins = setUp([], [active, held]);
    await closeCrmForVa(String(id()), null);
    assert.equal(active.status, 'ended');
    assert.ok(active.endDate <= new Date());
    assert.equal(held.status, 'ended');
    assert.equal(held.endDate.getTime(), past.getTime());
    assert.equal(checkins.mock.callCount(), 2);
  });
});

describe('closeCrmForClient', () => {
  it('turns the login off and puts active assignments on hold', async () => {
    const client = login(['client']);
    const active = assignment('active');
    const ended = assignment('ended');
    setUp([client], [active, ended]);
    await closeCrmForClient(String(id()), null);
    assert.equal(client.isActive, false);
    assert.equal(active.status, 'on_hold');
    assert.equal(active.endDate, null);
    assert.equal(ended.status, 'ended');
  });
});
