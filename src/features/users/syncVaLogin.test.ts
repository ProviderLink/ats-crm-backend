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
const Candidate = require('../candidates/candidate.model').default;
const { updateCandidate } = require('../candidates/candidate.service');
const activityLog = require('../activity-logs/activityLog.model').default;
const { initializeSockets } = require('../../sockets');
const User = require('./user.model').default;

// Saving announces the change to open screens; this server never listens.
initializeSockets(require('node:http').createServer());

const id = () => new mongoose.Types.ObjectId();

function setUp(withLogin = true) {
  const candidate = Candidate.hydrate({
    _id: id(),
    firstName: 'Ana',
    lastName: 'Cruz',
    email: 'ana@example.com',
    phone: '+63 900 000 0000',
    status: 'hired',
  });
  const login = User.hydrate({
    _id: id(),
    firstName: 'Ana',
    lastName: 'Cruz',
    email: 'ana@work.example.com',
    phone: '+63 900 000 0000',
    roles: ['va'],
    appAccess: ['crm'],
    isActive: true,
    candidateRef: candidate._id,
  });
  mock.method(candidate, 'save', async () => candidate);
  const saveLogin = mock.method(login, 'save', async () => login);
  mock.method(Candidate, 'findById', async () => candidate);
  mock.method(User, 'findOne', async () => (withLogin ? login : null));
  mock.method(activityLog, 'create', async () => ({}));
  return { candidate, login, saveLogin };
}

afterEach(() => mock.restoreAll());

describe('editing a VA in the ATS', () => {
  it('puts the new name on the CRM login and keeps its email', async () => {
    const { candidate, login } = setUp();
    await updateCandidate(
      String(candidate._id),
      { lastName: 'Reyes' },
      String(id())
    );
    assert.equal(candidate.lastName, 'Reyes');
    assert.equal(login.firstName, 'Ana');
    assert.equal(login.lastName, 'Reyes');
    assert.equal(login.email, 'ana@work.example.com');
  });

  it('leaves the login alone when only other details change', async () => {
    const { candidate, saveLogin } = setUp();
    await updateCandidate(
      String(candidate._id),
      { cityOfResidence: 'Cebu' },
      String(id())
    );
    assert.equal(candidate.cityOfResidence, 'Cebu');
    assert.equal(saveLogin.mock.callCount(), 0);
  });

  it('works for a candidate without a CRM login', async () => {
    const { candidate, saveLogin } = setUp(false);
    await updateCandidate(String(candidate._id), { firstName: 'Anna' }, null);
    assert.equal(candidate.firstName, 'Anna');
    assert.equal(saveLogin.mock.callCount(), 0);
  });
});
