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
const Application = require('../applications/application.model').default;
const Job = require('../jobs/job.model').default;
const Assignment = require('./assignment.model').default;
const { tasksForAssignment, tasksFromResponsibilities } = require('./jobTasks');

describe('tasks from a job post', () => {
  const tasks = tasksFromResponsibilities as (r: string[]) => string[];

  it('keeps plain tasks as written, once each', () => {
    assert.deepEqual(
      tasks(['Graphic Design', '* Verify  coverage.', 'verify coverage', '']),
      ['Graphic Design', 'Verify coverage.']
    );
  });

  it('leaves out section headings glued to a task', () => {
    assert.deepEqual(
      tasks([
        '1. Handling Faxes/ Filing Documents in EMR:',
        'File incoming faxes\n2. Follow-Up Duties',
        'Confirm plan type\nBenefits Review',
        'Verify CPT coverage',
      ]),
      ['File incoming faxes', 'Confirm plan type', 'Verify CPT coverage']
    );
  });

  it('splits a list pasted into one entry', () => {
    assert.deepEqual(
      tasks(['Daily Bookkeeping\n- Record payments\n- Send invoices']),
      ['Record payments', 'Send invoices']
    );
    assert.deepEqual(tasks(['* Document visits * Assist with charting']), [
      'Document visits',
      'Assist with charting',
    ]);
  });

  it('stops at the qualifications and leaves out pay', () => {
    assert.deepEqual(
      tasks([
        'Bookkeeper (full-time) - $5.00 hour',
        'Responsibilities',
        'Prepare letters of medical necessity when required',
        'Prior authorizations follow-up',
        'Bilingual required.',
        'Send statements\nQualifications',
        'Organized and detail-oriented',
      ]),
      [
        'Prepare letters of medical necessity when required',
        'Prior authorizations follow-up',
        'Send statements',
      ]
    );
  });
});

describe('tasks for an assignment', () => {
  afterEach(() => mock.restoreAll());
  const id = () => new mongoose.Types.ObjectId();
  const va = id();
  const ask = (candidateRef: unknown = va) =>
    tasksForAssignment(String(id()), {
      roles: ['va'],
      candidateRef: String(candidateRef),
    });
  const found = (doc: unknown) => () => ({ select: async () => doc });

  it('come from the job the VA was hired on', async () => {
    const [applicationId, jobId] = [id(), id()];
    mock.method(Assignment, 'findById', found({ candidateId: va, applicationId }));
    const app = mock.method(Application, 'findById', found({ jobId }));
    const job = mock.method(Job, 'findById', found({ responsibilities: ['File faxes'] }));
    assert.deepEqual(await ask(), ['File faxes']);
    assert.equal((app.mock.calls[0] as any).arguments[0], applicationId);
    assert.equal((job.mock.calls[0] as any).arguments[0], jobId);
  });

  it('are empty when no hire matches', async () => {
    mock.method(Assignment, 'findById', found({ candidateId: va, clientId: id() }));
    mock.method(Application, 'findOne', () => ({
      sort: () => ({ select: async () => null }),
    }));
    assert.deepEqual(await ask(), []);
  });

  it("are not shown for another VA's assignment", async () => {
    mock.method(Assignment, 'findById', found({ candidateId: va }));
    await assert.rejects(ask(id()), { statusCode: 403 });
  });
});
