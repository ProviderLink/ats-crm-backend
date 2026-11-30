import { Router } from 'express';
import authenticate from '../../shared/middleware/authenticate';
import {
  hasPermission,
  requireAppAccess,
  requirePermission,
} from '../../shared/middleware/authorize';
import AppError from '../../shared/utils/AppError';
import catchAsync from '../../shared/utils/catchAsync';
import mongoose from 'mongoose';
import {
  assertCandidateVisible,
  isCandidateScoped,
} from '../../shared/utils/candidateScope';
import Application from '../applications/application.model';
import Interview from '../interviews/interview.model';
import { getAllLogs, getResourceLogs } from './activityLog.controller';

const router = Router();

/**
 * The permission that already lets someone read each kind of record. Anyone who
 * can open a candidate, job or client may read that record's own activity; the
 * global feed and every other record type (team members, settings, tags, CRM)
 * still need `activityLogs.read`.
 */
const RECORD_READ_PERMISSION: Record<string, [string, string]> = {
  candidate: ['candidates', 'read'],
  application: ['candidates', 'read'],
  interview: ['interviews', 'read'],
  job: ['jobs', 'read'],
  client: ['clients', 'read'],
};

/** Record types whose history is about one candidate. */
const CANDIDATE_RECORDS = ['candidate', 'application', 'interview'];

const RECORD_NOT_FOUND = {
  code: 'RESOURCE_NOT_FOUND',
  message: 'Record not found',
};

/**
 * A restricted user (interviewer) may only read the history of a candidate
 * assigned to them, or of that candidate's applications and interviews.
 * Anything else answers 404, the same as a made-up id.
 */
async function assertRecordVisible(
  user: { _id: string; roles: string[] },
  resourceType: string,
  resourceId: string
): Promise<void> {
  const notFound = () =>
    new AppError(404, RECORD_NOT_FOUND.code, RECORD_NOT_FOUND.message);
  if (!mongoose.isValidObjectId(resourceId)) throw notFound();

  let candidateId: unknown = resourceId;
  if (resourceType === 'application') {
    const app = await Application.findById(resourceId).select('candidateId');
    if (!app) throw notFound();
    candidateId = app.candidateId;
  } else if (resourceType === 'interview') {
    const interview = await Interview.findById(resourceId).select('candidateId');
    if (!interview) throw notFound();
    candidateId = interview.candidateId;
  }
  await assertCandidateVisible(user, candidateId, RECORD_NOT_FOUND);
}

const canReadRecordLogs = catchAsync(async (req, _res, next) => {
  const user = req.user!;
  const { resourceType, resourceId } = req.params;

  // Checked first, so holding activityLogs.read (e.g. interviewer + account
  // manager) does not get a restricted user round it.
  if (isCandidateScoped(user) && CANDIDATE_RECORDS.includes(resourceType)) {
    await assertRecordVisible(user, resourceType, resourceId);
  }

  if (hasPermission(user, 'activityLogs', 'read')) return next();

  const rule = RECORD_READ_PERMISSION[resourceType];
  if (
    rule &&
    user.appAccess.includes('ats') &&
    hasPermission(user, rule[0], rule[1])
  ) {
    return next();
  }

  throw new AppError(
    403,
    'AUTH_INSUFFICIENT_PERMISSIONS',
    'You do not have permission to perform this action'
  );
});

router.use(authenticate);
// The activity log is an ATS feature. Account managers only have CRM access, so
// holding `activityLogs.read` no longer lets them read every candidate, job and
// client log.
router.use(requireAppAccess('ats'));

router.get('/', requirePermission('activityLogs', 'read'), getAllLogs);

router.get('/:resourceType/:resourceId', canReadRecordLogs, getResourceLogs);

export default router;
