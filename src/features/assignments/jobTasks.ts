import AppError from '../../shared/utils/AppError';
import { assertOwnsCandidate, type CrmActor } from '../../shared/utils/crmScope';
import Application from '../applications/application.model';
import Job from '../jobs/job.model';
import Assignment from './assignment.model';

const BULLET = /^(?:[-–—*•·●▪◦]+|\d{1,2}[.)])\s*/;
const NUMBERED = /^\d{1,2}[.)]\s/;
/** Titles over the whole list, not a task themselves. */
const LIST_TITLE =
  /^(?:(?:key|core|main|primary|daily|job)\s+)?(?:responsibilities|duties|tasks)(?:\s+include)?:?$/i;
/** From here on a post describes the person or the offer, not the work. */
const END_OF_TASKS =
  /^(?:(?:preferred|required|minimum)\s+)?(?:qualifications?|requirements?|skills?|experience|benefits|compensation|what we offer)(?:\s*(?:&|and)\s*\w+)?:?$/i;
/** Asks something of the applicant, or states the pay. */
const NOT_WORK =
  /^(?:requires?|strong|excellent|proven|ability to|experience|knowledge of|must (?:have|be))\b|^(?:previous|prior)\b.*\bexperience\b|(?<!\b(?:when|if|as|where)\s)\b(?:required|preferred|a plus)\)?\.?$|\$\s?\d/i;

const MAX_HEADING = 70;

/**
 * The tasks in a job post's responsibilities, one per line.
 *
 * Posts are pasted from documents, so an entry can hold several lines, and
 * often ends with the heading of the next section ("Verify CPT coverage\n
 * Pre-Authorization Management"). Headings, qualifications and pay are left
 * out: a VA picks from this list to say what they did.
 */
export function tasksFromResponsibilities(responsibilities: string[]): string[] {
  const tasks = new Map<string, string>();
  let ended = false;

  responsibilities.forEach((entry, index) => {
    const lines = entry
      // Letters joined into one by PDF text (ﬁ, ﬀ) become normal letters.
      .normalize('NFKC')
      .split(/\r?\n|\s(?=[*•●▪]\s)/)
      .map(line => line.trim())
      .filter(line => /\p{L}/u.test(line));

    lines.forEach((line, i) => {
      const text = line.replace(BULLET, '').replace(/\s+/g, ' ').trim();
      if (LIST_TITLE.test(text)) {
        ended = false;
        return;
      }
      if (END_OF_TASKS.test(text)) ended = true;
      if (ended || NOT_WORK.test(text)) return;

      const bulleted = BULLET.test(line) && !NUMBERED.test(line);
      const next = lines[i + 1];
      const short = text.length <= MAX_HEADING && !/[.;]$/.test(text);
      const isHeading =
        text.endsWith(':') ||
        (short &&
          !bulleted &&
          lines.length > 1 &&
          // Last line, leading into the next entry; or above a bulleted list.
          (next === undefined
            ? index < responsibilities.length - 1
            : BULLET.test(next) && !NUMBERED.test(next)));
      if (isHeading) return;

      const key = text.toLowerCase().replace(/[.;]$/, '');
      if (!tasks.has(key)) tasks.set(key, text);
    });
  });
  return [...tasks.values()];
}

/**
 * Tasks a VA can pick when logging work on one of their assignments, from the
 * ATS job they were hired on. Empty when there is no such job or it lists none.
 */
export async function tasksForAssignment(
  assignmentId: string,
  actor: CrmActor
): Promise<string[]> {
  const assignment = await Assignment.findById(assignmentId).select(
    'candidateId clientId applicationId'
  );
  if (!assignment)
    throw new AppError(404, 'ASSIGNMENT_NOT_FOUND', 'Assignment not found');
  assertOwnsCandidate(actor, assignment.candidateId);

  // Assignments made by hand do not name their hire: take the latest one.
  const hire = assignment.applicationId
    ? await Application.findById(assignment.applicationId).select('jobId')
    : await Application.findOne({
        candidateId: assignment.candidateId,
        clientId: assignment.clientId,
        phase: 'hired',
      })
        .sort({ hiredAt: -1 })
        .select('jobId');
  if (!hire) return [];
  const job = await Job.findById(hire.jobId).select('responsibilities');
  return tasksFromResponsibilities(job?.responsibilities ?? []);
}
