/**
 * Hire dates are calendar days. They are stored at 12:00 UTC so the same day
 * shows in every office (Texas is UTC-6/-5, Dhaka UTC+6): midnight UTC would
 * show as the day before in Texas.
 */

const EARLIEST = Date.UTC(2000, 0, 1);

/** `YYYY-MM-DD` -> Date at 12:00 UTC, or null when not a real calendar day. */
export function parseHireDay(day: string): Date | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
  if (!m) return null;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const date = new Date(Date.UTC(y, mo - 1, d, 12));
  // Rejects 2026-02-30 and the like, which Date would roll over.
  if (
    date.getUTCFullYear() !== y ||
    date.getUTCMonth() !== mo - 1 ||
    date.getUTCDate() !== d
  ) {
    return null;
  }
  return date;
}

/**
 * Why a hire day is not acceptable, or null when it is. "Today" anywhere in
 * the world is allowed, so a recruiter ahead of UTC is not refused.
 */
export function hireDayProblem(date: Date, now: Date = new Date()): string | null {
  if (date.getTime() < EARLIEST) return 'The hire date is too far in the past';
  const latestAllowed = now.getTime() + 14 * 60 * 60 * 1000; // UTC+14
  if (date.getTime() - 12 * 60 * 60 * 1000 > latestAllowed) {
    return 'The hire date cannot be in the future';
  }
  return null;
}

/** Date -> `YYYY-MM-DD` (UTC), for activity log text. */
export function formatHireDay(date: Date | null | undefined): string {
  return date ? date.toISOString().slice(0, 10) : 'none';
}
