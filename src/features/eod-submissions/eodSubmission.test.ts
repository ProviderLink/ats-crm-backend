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
const EodSubmission = require('./eodSubmission.model').default;
const activityLog = require('../activity-logs/activityLog.model').default;
const settings = require('../settings/settings.model').default;
const { clearCompanyTimezoneCache } = require('../../shared/utils/companyTimezone');
const { initializeSockets } = require('../../sockets');
const {
  createEodSubmission,
  updateEodSubmission,
} = require('./eodSubmission.service');
const { updateEodSchema } = require('./eodSubmission.routes');
initializeSockets(require('node:http').createServer());

const id = () => new mongoose.Types.ObjectId();
const row = {
  task: 'Scheduling',
  description: 'Booked visits',
  quantity: 3,
  status: 'completed',
  timeSpent: 60,
};

/** An EOD filed for Monday 4 January, with the clock set to `now`. */
function setUp(now: string) {
  mock.timers.enable({ apis: ['Date'], now: new Date(now) });
  clearCompanyTimezoneCache();
  mock.method(settings, 'getSettings', async () => ({
    companyTimezone: 'America/Chicago',
  }));
  const logs: any[] = [];
  mock.method(activityLog, 'create', async (l: any) => logs.push(l));
  const eod = EodSubmission.hydrate({
    _id: id(),
    assignmentId: id(),
    candidateId: id(),
    clientId: id(),
    date: new Date('2027-01-04T06:00:00Z'),
    dateKey: '2027-01-04',
    shiftStart: '09:00',
    shiftEnd: '17:00',
    hoursWorked: 8,
    workEntries: [row],
    pendingTasks: 'None',
    blockers: 'None',
    communicatedWithClient: 'yes',
  });
  let saves = 0;
  eod.save = async () => {
    const invalid = eod.validateSync();
    if (invalid) throw invalid;
    saves++;
  };
  mock.method(EodSubmission, 'findById', async () => eod);
  const actor = { roles: ['va'], candidateRef: String(eod.candidateId) };
  return { eod, logs, actor, saves: () => saves };
}

afterEach(() => {
  mock.timers.reset();
  mock.restoreAll();
});

describe('editing a submitted EOD', () => {
  it('is allowed the same company day, even when UTC is already tomorrow', async () => {
    // 11:30 PM on 4 January in Texas.
    const { eod, logs, actor, saves } = setUp('2027-01-05T05:30:00Z');
    const result = await updateEodSubmission(
      String(eod._id),
      { shiftStart: '09:00', shiftEnd: '13:00', workEntries: [{ ...row, quantity: 5 }], pendingTasks: 'None' },
      actor,
      String(id())
    );
    assert.equal(saves(), 1);
    assert.equal(result.hoursWorked, 4);
    assert.equal(result.workEntries[0].quantity, 5);
    assert.equal(result.date, '2027-01-04');
    await new Promise(r => setImmediate(r));
    // Only what really changed, though the form sends every field.
    assert.deepEqual(logs[0].metadata.changes, [
      'Shift times updated',
      'Work entries updated',
    ]);
  });

  it('is refused once the company day is over', async () => {
    // 12:01 AM on 5 January in Texas.
    const { eod, actor, saves } = setUp('2027-01-05T06:01:00Z');
    await assert.rejects(
      updateEodSubmission(String(eod._id), { pendingTasks: 'Late' }, actor),
      { statusCode: 409, code: 'EOD_LOCKED' }
    );
    assert.equal(saves(), 0);
    assert.equal(eod.pendingTasks, 'None');
  });

  it("is refused for another VA's report", async () => {
    const { eod, saves } = setUp('2027-01-04T20:00:00Z');
    await assert.rejects(
      updateEodSubmission(
        String(eod._id),
        { pendingTasks: 'x' },
        { roles: ['va'], candidateRef: String(id()) }
      ),
      { statusCode: 403 }
    );
    assert.equal(saves(), 0);
  });

  it('cannot move the report, set hours by hand or empty it', () => {
    const parsed = updateEodSchema.parse({
      assignmentId: 'other',
      date: '2027-01-01',
      hoursWorked: 24,
      pendingTasks: 'None',
    });
    assert.deepEqual(parsed, { pendingTasks: 'None' });
    assert.equal(updateEodSchema.safeParse({ workEntries: [] }).success, false);
    assert.equal(
      updateEodSchema.safeParse({ communicatedWithClient: null }).success,
      false
    );
  });

  it('still leaves one EOD per day: a second one is refused', async () => {
    const { eod, actor } = setUp('2027-01-04T20:00:00Z');
    mock.method(Assignment, 'findById', async () => ({
      _id: eod.assignmentId,
      candidateId: eod.candidateId,
      clientId: eod.clientId,
      status: 'active',
    }));
    mock.method(EodSubmission, 'findOne', async (q: any) =>
      q.dateKey === eod.dateKey ? eod : null
    );
    const create = mock.method(EodSubmission, 'create', async () => eod);
    await assert.rejects(
      createEodSubmission(
        { assignmentId: String(eod.assignmentId), shiftStart: '09:00', shiftEnd: '17:00', pendingTasks: 'None' },
        null,
        actor
      ),
      { statusCode: 409, code: 'EOD_ALREADY_SUBMITTED' }
    );
    assert.equal(create.mock.callCount(), 0);
  });
});
