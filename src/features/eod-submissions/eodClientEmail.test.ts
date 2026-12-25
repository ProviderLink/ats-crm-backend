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
const Settings = require('../settings/settings.model').default;
const activityLog = require('../activity-logs/activityLog.model').default;
const email = require('../../shared/utils/email');
const { updateSettings } = require('../settings/settings.service');
const { initializeSockets } = require('../../sockets');
const EodSubmission = require('./eodSubmission.model').default;
const { buildClientEodEmail, emailEodToClient } = require('./eodClientEmail');
const { createEodSubmission } = require('./eodSubmission.service');
initializeSockets(require('node:http').createServer());

const id = () => new mongoose.Types.ObjectId();
const query = (value: unknown): any => {
  const q: any = Promise.resolve(value);
  q.select = () => q;
  return q;
};
const [clientId, managerId, assignmentId, candidateId] = [id(), id(), id(), id()];

const eod: any = {
  _id: String(id()),
  assignmentId: String(assignmentId),
  candidateId: String(candidateId),
  clientId: String(clientId),
  dateKey: '2027-01-04',
  shiftStart: '09:00',
  shiftEnd: '17:30',
  hoursWorked: 8.5,
  workEntries: [
    {
      task: 'Billing <b>',
      description: 'Sent invoices\nCalled payers & patients',
      quantity: 12,
      status: 'completed',
      timeSpent: 90,
    },
  ],
  pendingTasks: 'Two follow-ups',
  blockers: 'None.',
  notes: 'Internal remark',
  clientNote: null,
};

/** `enabled` undefined is a settings record from before the switch existed. */
function setUp(
  over: { enabled?: boolean; status?: string; account?: unknown; fails?: boolean } = {}
) {
  const sent: any[] = [];
  const stored = Settings.hydrate({
    _id: id(),
    ...(over.enabled !== undefined && { eodClientEmail: { enabled: over.enabled } }),
  });
  mock.method(Settings, 'getSettings', async () => stored);
  mock.method(Client, 'findById', async () => ({
    _id: clientId,
    companyName: 'Clinic',
    status: over.status ?? 'active',
    email: 'office@clinic.test',
    contacts: [
      { name: 'Second', email: 'second@clinic.test', isPrimary: false },
      { name: 'Dr. Lee', email: 'Lee@clinic.test', isPrimary: true },
    ],
  }));
  mock.method(Client, 'exists', async () => ({ _id: id() }));
  mock.method(User, 'findOne', async (q: any) =>
    q.email ? (over.account ?? null) : { email: 'manager@arista.test' }
  );
  mock.method(Candidate, 'findById', () =>
    query({ firstName: 'Ana', lastName: 'Cruz' })
  );
  mock.method(Assignment, 'findById', () =>
    query({ _id: assignmentId, candidateId, clientId, status: 'active', accountManagerId: managerId })
  );
  mock.method(activityLog, 'create', async () => ({}));
  mock.method(email, 'sendEmail', async (m: any) => {
    if (over.fails) throw new Error('mail server down');
    sent.push(m);
  });
  const marked = mock.method(EodSubmission, 'updateOne', async () => ({}));
  return { sent, stored, marked: () => marked.mock.callCount() };
}

afterEach(() => mock.restoreAll());

describe('emailing an EOD to the client', () => {
  it('is off until switched on, also for settings saved before it existed', async () => {
    for (const enabled of [undefined, false]) {
      const { sent, marked } = setUp({ enabled });
      await emailEodToClient(eod);
      assert.equal(sent.length, 0);
      assert.equal(marked(), 0);
      mock.restoreAll();
    }
  });

  it('goes to the primary contact, with replies to the account manager', async () => {
    const { sent, marked } = setUp({ enabled: true });
    await emailEodToClient(eod);
    assert.equal(sent.length, 1);
    assert.deepEqual(sent[0].to, ['lee@clinic.test']);
    assert.equal(sent[0].replyTo, 'manager@arista.test');
    assert.equal(marked(), 1);
  });

  it("goes to the client's own login, never to staff or another client", async () => {
    const accounts: [unknown, number][] = [
      [{ roles: ['client'], clientRef: clientId }, 1],
      [{ roles: ['admin'] }, 0],
      [{ roles: ['client'], clientRef: id() }, 0],
    ];
    for (const [account, expected] of accounts) {
      const { sent } = setUp({ enabled: true, account });
      await emailEodToClient(eod);
      assert.equal(sent.length, expected);
      mock.restoreAll();
    }
  });

  it('does not go to a client who is no longer active', async () => {
    const { sent } = setUp({ enabled: true, status: 'inactive' });
    await emailEodToClient(eod);
    assert.equal(sent.length, 0);
  });

  it('never breaks submitting, and is not marked as sent when it failed', async () => {
    const { marked } = setUp({ enabled: true, fails: true });
    mock.method(EodSubmission, 'findOne', async () => null);
    mock.method(EodSubmission, 'create', async (d: any) => new EodSubmission(d));
    const saved = await createEodSubmission(
      { assignmentId: String(assignmentId), shiftStart: '09:00', shiftEnd: '17:00', pendingTasks: 'None', workEntries: [] },
      String(id())
    );
    assert.ok(saved._id);
    await new Promise(r => setTimeout(r, 50));
    assert.equal(marked(), 0);
  });

  it('is sent once on submitting', async () => {
    const { sent } = setUp({ enabled: true });
    mock.method(EodSubmission, 'findOne', async () => null);
    mock.method(EodSubmission, 'create', async (d: any) => new EodSubmission(d));
    await createEodSubmission(
      { assignmentId: String(assignmentId), shiftStart: '09:00', shiftEnd: '17:00', pendingTasks: 'None', workEntries: [] },
      String(id())
    );
    await new Promise(r => setTimeout(r, 50));
    assert.equal(sent.length, 1);
  });
});

describe('the email', () => {
  const built = buildClientEodEmail({ contactName: 'Dr. Lee', vaName: 'Ana Cruz', eod });

  it('says who and when in the subject, and nothing about the work', () => {
    assert.equal(built.subject, 'Daily report from Ana Cruz: Monday, January 4, 2027');
  });

  it('has the report, with typed text made safe', () => {
    assert.match(built.html, /Billing &lt;b&gt;/);
    assert.match(built.html, /Sent invoices<br>Called payers &amp; patients/);
    assert.match(built.text, /9:00 AM to 5:30 PM \(8\.5 hours\)/);
    assert.match(built.text, /quantity 12, 1h 30m, completed/);
    // "None." is not a blocker, and an empty note has no section.
    assert.match(built.text, /Blockers:\nNone$/);
    assert.doesNotMatch(built.text, /Note for you/);
  });

  it("leaves out the VA's own notes", () => {
    assert.doesNotMatch(built.html + built.text, /Internal remark/);
  });
});

describe('the switch', () => {
  it('can be turned on, is logged, and other settings leave it alone', async () => {
    const { stored } = setUp();
    const logs = mock.method(activityLog, 'create', async () => ({}));
    stored.save = async () => stored;
    await updateSettings({ ai: { resumeParsing: false } });
    assert.equal(stored.eodClientEmail.enabled, false);
    const result = await updateSettings({ eodClientEmail: { enabled: true } });
    assert.equal(result.eodClientEmail.enabled, true);
    await new Promise(r => setImmediate(r));
    assert.deepEqual((logs.mock.calls.at(-1) as any).arguments[0].metadata.changes, [
      'EOD email to clients changed from "off" to "on"',
    ]);
  });
});
