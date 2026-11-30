import type { IJob } from './job.types';

/**
 * The fields of a job that anonymous visitors (the careers portal) may see.
 * Internal fields — client, owner/editor ids, pipeline, tags, priority — are
 * left out; signed-in staff still receive the full job.
 */
export const toPublicJob = (job: IJob) => ({
  _id: job._id,
  title: job.title,
  description: job.description,
  status: job.status,
  jobType: job.jobType,
  locationType: job.locationType,
  location: job.location,
  experienceLevel: job.experienceLevel,
  openings: job.openings,
  requirements: job.requirements,
  responsibilities: job.responsibilities,
  skills: job.skills,
  benefits: job.benefits,
  salaryRange: job.salaryRange,
  applicationDeadline: job.applicationDeadline,
  createdAt: job.createdAt,
  updatedAt: job.updatedAt,
});

/**
 * Start of the current UTC day. The job form saves a deadline as a calendar
 * date at 00:00 UTC, and the careers page shows it as "Due today" for that
 * whole UTC day, so a deadline stays open until the end of its UTC day.
 */
export const startOfUtcDay = (now: Date = new Date()): Date =>
  new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));

/** True once the job's application deadline day has fully passed. */
export const isPastApplicationDeadline = (
  job: Pick<IJob, 'applicationDeadline'>,
  now: Date = new Date()
): boolean => {
  if (!job.applicationDeadline) return false;
  const deadline = new Date(job.applicationDeadline);
  if (Number.isNaN(deadline.getTime())) return false;
  return deadline < startOfUtcDay(now);
};

/**
 * Mongo filter for jobs whose deadline is not set or has not passed, matching
 * isPastApplicationDeadline. `null` also matches jobs with no deadline field.
 */
export const deadlineNotPassedFilter = (now: Date = new Date()) => ({
  $or: [
    { applicationDeadline: null },
    { applicationDeadline: { $gte: startOfUtcDay(now) } },
  ],
});
