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
const Assignment = require('./assignment.model').default;
const Candidate = require('../candidates/candidate.model').default;
const Client = require('../clients/client.model').default;
const Job = require('../jobs/job.model').default;
const User = require('../users/user.model').default;
const SurveyReminder = require('../survey-reminders/surveyReminder.model').default;
const activityLog = require('../activity-logs/activityLog.model').default;
const settings = require('../settings/settings.model').default;
const {
  assignmentDetailsFromHire,
  createAssignmentForHire,
  syncAssignmentWithHire,
} = require('./hireAssignment');

const id = () => new mongoose.Types.ObjectId();
/** A query that resolves to `value` whatever is chained onto it. */
const query = (value: unknown): any => {
  const q: any = Promise.resolve(value);
  for (const m of ['select', 'sort', 'lean']) q[m] = () => q;
  return q;
};
const DAY = 24 * 60 * 60 * 1000;

function setUp(over: { eligibility?: string; clientStatus?: string; open?: boolean; manager?: unknown } = {}) {
  const manager = 'manager' in over ? over.manager : { _id: id() };
  const saved: any[] = [];
  const reminders: any[] = [];
  mock.method(settings, 'getSettings', async () => ({
    companyTimezone: 'America/Chicago',
  }));
  mock.method(Candidate, 'findById', () =>
    query({ eligibilityStatus: over.eligibility ?? 'eligible' })
  );
  mock.method(Client, 'findById', () =>
    query({ status: over.clientStatus ?? 'active' })
  );
  mock.method(Job, 'findById', () => query({ title: ' Medical Scribe ' }));
  mock.method(User, 'findOne', () => query(manager));
  mock.method(Assignment, 'findOne', () => query(null));
  mock.method(Assignment, 'exists', () => query(over.open ? { _id: id() } : null));
  mock.method(Assignment, 'create', async (data: unknown) => {
    const doc = new Assignment(data);
    const invalid = doc.validateSync();
    if (invalid) throw invalid;
    saved.push(doc);
    return doc;
  });
  mock.method(SurveyReminder, 'insertMany', async (r: any[]) => {
    reminders.push(...r);
  });
  mock.method(activityLog, 'create', async () => ({}));
  return { saved, reminders, manager: manager as any };
}

const hire = (over: Record<string, unknown> = {}) => ({
  _id: id(),
  candidateId: id(),
  clientId: id(),
  jobId: id(),
  hiredAt: new Date(),
  ...over,
});

afterEach(() => mock.restoreAll());

describe('assignmentDetailsFromHire', () => {
  it('takes role, hours and day from the hire', () => {
    const d = assignmentDetailsFromHire(
      {
        // 11 PM on 14 December in Texas, already the 15th in UTC.
        hiredAt: new Date('2026-12-15T05:00:00Z'),
        officeHours: { days: [1, 2, 3, 4, 5], start: '09:00', end: '13:00', timeZone: 'America/Chicago', note: null },
      },
      ' Virtual Bookkeeper ',
      'America/Chicago'
    );
    assert.equal(d.serviceType, 'Virtual Bookkeeper');
    assert.equal(d.weeklyHours, 20);
    assert.equal(d.startDate.toISOString(), '2026-12-14T12:00:00.000Z');
  });

  it('falls back to a general role and 40 hours, and reads text dates', () => {
    const d = assignmentDetailsFromHire(
      { hiredAt: '2026-03-12T12:00:00.000Z' },
      null,
      'America/Chicago'
    );
    assert.equal(d.serviceType, 'Virtual Assistant');
    assert.equal(d.weeklyHours, 40);
    assert.equal(d.startDate.toISOString().slice(0, 10), '2026-03-12');
  });
});

describe('createAssignmentForHire', () => {
  it('creates an active assignment linked to the hire, with check-ins', async () => {
    const { saved, reminders, manager } = setUp();
    const h = hire();
    const result = await createAssignmentForHire(h, String(id()));
    assert.ok('created' in result);
    assert.equal(saved.length, 1);
    assert.equal(saved[0].status, 'active');
    assert.equal(saved[0].serviceType, 'Medical Scribe');
    assert.equal(String(saved[0].applicationId), String(h._id));
    assert.equal(String(saved[0].accountManagerId), String(manager._id));
    assert.equal(reminders.length, 4);
  });

  it('leaves out check-ins that are already past', async () => {
    const { reminders } = setUp();
    await createAssignmentForHire(
      hire({ hiredAt: new Date(Date.now() - 14 * DAY) }),
      null
    );
    assert.deepEqual(
      reminders.map(r => r.surveyType),
      ['30_day', 'monthly']
    );
  });

  it('creates nothing for a VA who left, an inactive client, a repeat, or no manager', async () => {
    for (const over of [
      { eligibility: 'permanently_ineligible' },
      { clientStatus: 'inactive' },
      { open: true },
      { manager: null },
    ]) {
      const { saved } = setUp(over);
      assert.ok('skipped' in (await createAssignmentForHire(hire(), null)));
      assert.equal(saved.length, 0);
      mock.restoreAll();
    }
  });
});

describe('syncAssignmentWithHire', () => {
  const before = hire({ hiredAt: new Date('2026-12-11T12:00:00Z') });
  const after = {
    ...before,
    hiredAt: new Date('2026-12-01T12:00:00Z'),
    officeHours: { days: [1, 2], start: '08:00', end: '18:00', timeZone: 'America/Chicago', note: null },
  };
  const existing = (over: Record<string, unknown> = {}) => {
    const doc = Assignment.hydrate({
      _id: id(),
      candidateId: before.candidateId,
      clientId: before.clientId,
      accountManagerId: id(),
      serviceType: 'x',
      weeklyHours: 40,
      status: 'active',
      startDate: new Date('2026-12-11T12:00:00Z'),
      ...over,
    });
    mock.method(Assignment, 'findOne', () => query(doc));
    const save = mock.method(doc, 'save', async () => doc);
    return { doc, save };
  };

  it('carries a corrected date and new office hours over', async () => {
    setUp();
    const { doc, save } = existing();
    await syncAssignmentWithHire(before, after);
    assert.equal(doc.startDate.toISOString().slice(0, 10), '2026-12-01');
    assert.equal(doc.weeklyHours, 20);
    assert.equal(save.mock.callCount(), 1);
  });

  it('keeps what an admin changed in the CRM', async () => {
    setUp();
    const { doc, save } = existing({
      weeklyHours: 30,
      startDate: new Date('2026-12-05T00:00:00Z'),
    });
    await syncAssignmentWithHire(before, after);
    assert.equal(doc.weeklyHours, 30);
    assert.equal(doc.startDate.toISOString().slice(0, 10), '2026-12-05');
    assert.equal(save.mock.callCount(), 0);
  });
});
