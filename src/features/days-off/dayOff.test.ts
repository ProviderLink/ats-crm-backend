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
const Candidate = require('../candidates/candidate.model').default;
const Client = require('../clients/client.model').default;
const User = require('../users/user.model').default;
const EodSubmission = require('../eod-submissions/eodSubmission.model').default;
const SurveyReminder = require('../survey-reminders/surveyReminder.model').default;
const Scorecard = require('../scorecards/scorecard.model').default;
const WorkEntry = require('../work-entries/workEntry.model').default;
const activityLog = require('../activity-logs/activityLog.model').default;
const settings = require('../settings/settings.model').default;
const email = require('../../shared/utils/email');
const vaEmail = require('../users/vaEmail.service');
const reminders = require('../eod-reminders/eodReminder.service');
const { clearCompanyTimezoneCache } = require('../../shared/utils/companyTimezone');
const { countWorkingDays } = require('../../shared/utils/companyDay');
const DayOff = require('./dayOff.model').default;
const { daysOffFrom } = require('./daysOff');
const { dayOffSchema } = require('./dayOff.routes');
const service = require('./dayOff.service');
const { countMissedInARow, runAmDigest } = require('../../jobs/amDigest.job');
const { runEodComplianceCheck } = require('../../jobs/eodCompliance.job');
const { refreshScorecards } = require('../scorecards/scorecard.service');

const id = () => new mongoose.Types.ObjectId();
const query = (value: unknown): any => {
  const q: any = Promise.resolve(value);
  for (const m of ['select', 'sort', 'lean']) q[m] = () => q;
  return q;
};

const [ana, ben, clinic, dental, manager] = [id(), id(), id(), id(), id()];
const assignment = (candidateId: unknown, clientId: unknown) => ({
  _id: id(),
  candidateId,
  clientId,
  accountManagerId: manager,
  status: 'active',
  startDate: new Date('2026-10-01T12:00:00Z'),
  weeklyHours: 40,
});
const anaClinic = assignment(ana, clinic);
const benDental = assignment(ben, dental);

const off = (type: string, from: string, to = from, over = {}) => ({
  type,
  from,
  to,
  clientIds: [],
  candidateId: null,
  ...over,
});
const NEW_YEAR = off('holiday', '2027-01-01');

/** Two VAs, `records` as the days off, the clock at `now`; emails are caught. */
function setUp(now: string, records: any[], filed: any[] = []) {
  mock.timers.enable({ apis: ['Date'], now: new Date(now) });
  clearCompanyTimezoneCache();
  const sent: any[] = [];
  mock.method(settings, 'getSettings', async () => ({
    companyTimezone: 'America/Chicago',
  }));
  mock.method(DayOff, 'find', (q: any) =>
    query(records.filter(r => r.from <= q.from.$lte && r.to >= q.to.$gte))
  );
  mock.method(Assignment, 'find', () => query([anaClinic, benDental]));
  mock.method(Candidate, 'find', () =>
    query([
      { _id: ana, firstName: 'Ana', lastName: 'A' },
      { _id: ben, firstName: 'Ben', lastName: 'B' },
    ])
  );
  mock.method(Candidate, 'findById', async (x: unknown) => ({
    _id: x,
    firstName: String(x) === String(ana) ? 'Ana' : 'Ben',
    lastName: 'X',
  }));
  mock.method(Client, 'find', () =>
    query([
      { _id: clinic, companyName: 'Clinic' },
      { _id: dental, companyName: 'Dental' },
    ])
  );
  mock.method(User, 'find', () =>
    query([{ _id: manager, firstName: 'Mia', email: 'mia@example.com' }])
  );
  mock.method(SurveyReminder, 'find', () => query([]));
  mock.method(EodSubmission, 'find', () => query(filed));
  mock.method(EodSubmission, 'findOne', async () => null);
  mock.method(vaEmail, 'vaCanSignIn', async () => true);
  mock.method(vaEmail, 'getVaActiveEmail', async (c: any) =>
    `${c.firstName}@example.com`
  );
  mock.method(reminders, 'createEodReminder', async () => ({}));
  mock.method(activityLog, 'create', async () => ({}));
  mock.method(email, 'sendEmail', async (m: any) => sent.push(m));
  return sent;
}

afterEach(() => {
  mock.timers.reset();
  mock.restoreAll();
});

describe('days off', () => {
  it('covers every client, chosen clients, or one VA', () => {
    const d = daysOffFrom([
      NEW_YEAR,
      off('holiday', '2027-01-18', '2027-01-18', { clientIds: [clinic] }),
      off('leave', '2027-02-01', '2027-02-05', { candidateId: ben }),
    ]);
    assert.equal(d.isOff(anaClinic, '2027-01-01'), true);
    assert.equal(d.isOffForAll('2027-01-01'), true);
    assert.equal(d.isOff(anaClinic, '2027-01-18'), true);
    assert.equal(d.isOff(benDental, '2027-01-18'), false);
    assert.equal(d.isOffForAll('2027-01-18'), false);
    assert.equal(d.isOff(benDental, '2027-02-05'), true);
    assert.equal(d.isOff(benDental, '2027-02-06'), false);
    assert.equal(d.isOff(anaClinic, '2027-02-03'), false);
  });

  it('are not counted as working days', () => {
    // Monday to Sunday, with Tuesday and Saturday off.
    const isOff = (day: string) => ['2027-01-05', '2027-01-09'].includes(day);
    assert.equal(countWorkingDays('2027-01-04', '2027-01-10'), 5);
    assert.equal(countWorkingDays('2027-01-04', '2027-01-10', isOff), 4);
  });

  it('neither add to nor break a run of missed reports', () => {
    const isOff = (day: string) => day === '2027-01-12';
    const from = '2027-01-04';
    const filed = new Set(['2027-01-08']);
    // Mon 11 missed, Tue 12 off, Wed 13 missed.
    assert.equal(countMissedInARow('2027-01-13', from, filed, isOff), 2);
    // Nothing new was missed on the day off itself.
    assert.equal(countMissedInARow('2027-01-12', from, filed, isOff), 0);
  });

  it('must have a note', () => {
    const day = { type: 'holiday', from: '2027-01-01', to: '2027-01-01' };
    for (const note of [undefined, '', '  '])
      assert.equal(dayOffSchema.safeParse({ ...day, note }).success, false);
    assert.equal(dayOffSchema.safeParse({ ...day, note: 'New Year' }).success, true);
  });

  it('must have an order, a VA when it is for one, and a sane length', () => {
    const ok = (b: object) =>
      dayOffSchema.safeParse({ note: 'Approved', ...b }).success;
    const day = { from: '2027-01-01', to: '2027-01-01' };
    assert.equal(ok({ type: 'holiday', ...day }), true);
    assert.equal(ok({ type: 'leave', ...day }), false);
    assert.equal(ok({ type: 'excused', ...day, candidateId: String(ana) }), true);
    assert.equal(ok({ type: 'holiday', from: '2027-01-02', to: '2027-01-01' }), false);
    assert.equal(ok({ type: 'holiday', from: '2027-01-02', to: '2029-01-01' }), false);
    assert.equal(ok({ type: 'holiday', from: '2027-02-30', to: '2027-03-01' }), false);
  });
});

describe('the 5 PM reminder', () => {
  const to = (sent: any[]) => sent.map(m => m.to[0]);

  it('goes to nobody on a holiday for every client', async () => {
    const sent = setUp('2027-01-01T23:00:00Z', [NEW_YEAR]);
    await runEodComplianceCheck();
    assert.deepEqual(sent, []);
  });

  it('skips only the VA on leave, and still reaches the others', async () => {
    const sent = setUp('2027-01-05T23:00:00Z', [
      off('leave', '2027-01-04', '2027-01-06', { candidateId: ana }),
    ]);
    await runEodComplianceCheck();
    assert.deepEqual(to(sent), ['Ben@example.com']);
  });

  it('goes to both on a normal day', async () => {
    const sent = setUp('2027-01-05T23:00:00Z', [NEW_YEAR]);
    await runEodComplianceCheck();
    assert.equal(sent.length, 2);
  });
});

describe('the morning digest', () => {
  it('reports nothing on Monday after a Friday holiday', async () => {
    const sent = setUp('2027-01-04T14:00:00Z', [NEW_YEAR]);
    await runAmDigest();
    assert.deepEqual(sent, []);
  });

  it('would have reported both without it', async () => {
    const sent = setUp('2027-01-04T14:00:00Z', []);
    await runAmDigest();
    assert.match(sent[0].text, /Missing report for 2027-01-01:\n- Ana A \(Clinic\)\n- Ben B/);
  });

  it('waits out a holiday, then reports the day before it', async () => {
    const holiday = off('holiday', '2027-01-07');
    const onHoliday = setUp('2027-01-07T14:00:00Z', [NEW_YEAR, holiday]);
    await runAmDigest();
    assert.deepEqual(onHoliday, []);
    mock.timers.reset();
    mock.restoreAll();
    // Friday: Ana reported on Wednesday, Ben did not but was excused.
    const sent = setUp(
      '2027-01-08T14:00:00Z',
      [NEW_YEAR, holiday, off('excused', '2027-01-05', '2027-01-05', { candidateId: ben })],
      [
        { assignmentId: anaClinic._id, dateKey: '2027-01-06', blockers: 'None' },
        { assignmentId: benDental._id, dateKey: '2027-01-04', blockers: 'None' },
      ]
    );
    await runAmDigest();
    assert.match(sent[0].text, /Missing report for 2027-01-06:\n- Ben B \(Dental\)/);
    assert.doesNotMatch(sent[0].text, /Ana/);
  });
});

describe('days off for the CRM screens', () => {
  it("gives a VA only their own, without the reason", async () => {
    setUp('2027-01-05T15:00:00Z', [
      NEW_YEAR,
      off('leave', '2027-01-04', '2027-01-05', { candidateId: ana, note: 'Surgery' }),
    ]);
    const find = mock.method(Assignment, 'find', () => query([anaClinic]));
    const result = await service.daysOffByAssignment('2026-12-31', '2027-01-06', {
      _id: String(id()),
      roles: ['va'],
      candidateRef: String(ana),
    });
    assert.equal((find.mock.calls[0] as any).arguments[0].candidateId, String(ana));
    assert.deepEqual(result, {
      [String(anaClinic._id)]: ['2027-01-01', '2027-01-04', '2027-01-05'],
    });
  });

  it('limits an account manager to the assignments they manage', async () => {
    setUp('2027-01-05T15:00:00Z', [NEW_YEAR]);
    const find = mock.method(Assignment, 'find', () => query([]));
    await service.daysOffByAssignment('2027-01-01', '2027-01-01', {
      _id: String(manager),
      roles: ['account_manager'],
    });
    assert.equal(
      (find.mock.calls[0] as any).arguments[0].accountManagerId,
      String(manager)
    );
  });
});

describe('scorecards', () => {
  it('are worked out again for the VA excused afterwards', async () => {
    // Ben missed Wednesday 6 January; excused the week after.
    const days = ['2027-01-04', '2027-01-05', '2027-01-07', '2027-01-08'];
    setUp(
      '2027-01-12T15:00:00Z',
      [off('excused', '2027-01-06', '2027-01-06', { candidateId: ben })],
      days.map(dateKey => ({
        assignmentId: benDental._id,
        dateKey,
        createdAt: new Date(`${dateKey}T20:00:00Z`),
      }))
    );
    const week = new Date('2027-01-04T00:00:00Z');
    mock.method(Scorecard, 'find', () =>
      query([
        { assignmentId: anaClinic._id, weekStart: week },
        { assignmentId: benDental._id, weekStart: week },
      ])
    );
    mock.method(WorkEntry, 'find', () => query([]));
    const write = mock.method(Scorecard, 'findOneAndUpdate', async () => ({}));
    await refreshScorecards('2027-01-06', '2027-01-06', (a: any) =>
      String(a.candidateId) === String(ben)
    );
    assert.equal(write.mock.callCount(), 1);
    const [where, card] = (write.mock.calls[0] as any).arguments;
    assert.equal(String(where.assignmentId), String(benDental._id));
    assert.equal(where.weekStart.toISOString(), week.toISOString());
    assert.equal(card.eodComplianceRate, 100);
  });
});
