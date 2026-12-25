/**
 * Creates the CRM assignment for every VA who was already hired in the ATS
 * before hiring did it automatically. Sends no email.
 *
 * Left alone: VAs who left (ineligible), and any VA + client pair that ever
 * had an assignment, so one an admin ended is not brought back.
 *
 * Run ONLY after the backend with `EOD_START_DAY` is live: older code would
 * treat every linked VA as late with their reports and email them.
 *
 * Usage:
 *   ts-node --transpile-only src/scripts/link-existing-hires.ts            # list only
 *   ts-node --transpile-only src/scripts/link-existing-hires.ts --execute  # create
 *   ... --skip-client=<clientId>   leave one client out (repeatable)
 *
 * --execute writes the created ids to link-existing-hires-<time>.json; undo by
 * deleting those assignments and the survey reminders whose relatedId is one.
 */
import fs from 'fs';
import mongoose from 'mongoose';
import { env } from '../config/env';
import Application from '../features/applications/application.model';
import Assignment from '../features/assignments/assignment.model';
import {
  assignmentDetailsFromHire,
  createAssignmentForHire,
} from '../features/assignments/hireAssignment';
import Candidate from '../features/candidates/candidate.model';
import Client from '../features/clients/client.model';
import Job from '../features/jobs/job.model';
import { getCompanyTimezone } from '../shared/utils/companyTimezone';

const EXECUTE = process.argv.includes('--execute');
const SKIP_CLIENTS = new Set(
  process.argv
    .filter(a => a.startsWith('--skip-client='))
    .map(a => a.slice('--skip-client='.length))
);

async function main(): Promise<void> {
  await mongoose.connect(env.MONGODB_URI);
  const timeZone = await getCompanyTimezone();
  const hires = await Application.find({ phase: 'hired' }).sort({ hiredAt: -1 });

  const created: string[] = [];
  const counts = { link: 0, skip: 0 };
  const seen = new Set<string>();

  for (const hire of hires) {
    const [candidate, client, job, earlier] = await Promise.all([
      Candidate.findById(hire.candidateId).select(
        'firstName lastName eligibilityStatus'
      ),
      Client.findById(hire.clientId).select('companyName status'),
      Job.findById(hire.jobId).select('title'),
      Assignment.exists({
        candidateId: hire.candidateId,
        clientId: hire.clientId,
      }),
    ]);
    const pair = `${hire.candidateId}|${hire.clientId}`;
    const who = `${candidate?.firstName ?? '?'} ${candidate?.lastName ?? ''} -> ${client?.companyName?.trim() ?? '?'}`;

    let skipped: string | null = null;
    if (!candidate || !client) skipped = 'VA or client no longer exists';
    else if (SKIP_CLIENTS.has(String(client._id))) skipped = 'client left out';
    else if (candidate.eligibilityStatus === 'permanently_ineligible')
      skipped = 'VA has left';
    else if (client.status !== 'active') skipped = 'client is not active';
    else if (seen.has(pair)) skipped = 'same VA and client listed twice';
    else if (earlier) skipped = 'already had an assignment';
    seen.add(pair);

    if (!skipped && EXECUTE) {
      const result = await createAssignmentForHire(hire, null);
      if ('created' in result) created.push(String(result.created._id));
      else skipped = result.skipped;
    }
    if (skipped) {
      counts.skip++;
      console.log(`SKIP  ${who}  (${skipped})`);
      continue;
    }
    counts.link++;
    const d = assignmentDetailsFromHire(hire, job?.title, timeZone);
    console.log(
      `LINK  ${who}  |  ${d.serviceType}  |  ${d.weeklyHours} h  |  from ${d.startDate.toISOString().slice(0, 10)}`
    );
  }

  console.log(
    `\n${EXECUTE ? 'Created' : 'Would create'} ${counts.link}, skipped ${counts.skip}.`
  );
  if (EXECUTE) {
    const file = `link-existing-hires-${Date.now()}.json`;
    fs.writeFileSync(file, JSON.stringify(created, null, 2));
    console.log(`Created ids saved to ${file}`);
  } else {
    console.log('Nothing was changed. Add --execute to create them.');
  }
}

main()
  .then(() => mongoose.disconnect())
  .then(() => process.exit(0))
  .catch(error => {
    console.error(error);
    process.exit(1);
  });
