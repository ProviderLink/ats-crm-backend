import { isValidTimeZone } from '../../shared/utils/timezone';

/**
 * A hired VA's schedule for one client (one hire record): full- or
 * part-time, and office hours. Pure helpers; no database.
 */

export const EMPLOYMENT_TYPES = ['full_time', 'part_time'] as const;
export type EmploymentType = (typeof EMPLOYMENT_TYPES)[number];

export interface OfficeHours {
  /** Working days, 0 = Sunday … 6 = Saturday, sorted, no repeats. */
  days: number[];
  /** "HH:mm", 24-hour, in `timeZone`. `end` before `start` = past midnight. */
  start: string;
  end: string;
  /** IANA zone the hours are in, usually the client's (e.g. America/Chicago). */
  timeZone: string;
  /** Optional extra detail, e.g. "1 hour unpaid lunch". */
  note: string | null;
}

const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;
const DAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

/** Checks and tidies office hours; returns an error message or the value. */
export function normalizeOfficeHours(
  input: unknown
): { value: OfficeHours } | { error: string } {
  const o = (input ?? {}) as Partial<Record<keyof OfficeHours, unknown>>;
  const days = Array.isArray(o.days) ? o.days : [];
  if (days.length === 0) return { error: 'Choose at least one working day' };
  if (!days.every(d => Number.isInteger(d) && (d as number) >= 0 && (d as number) <= 6)) {
    return { error: 'Working days are invalid' };
  }
  const start = String(o.start ?? '');
  const end = String(o.end ?? '');
  if (!TIME.test(start) || !TIME.test(end)) {
    return { error: 'Enter start and end times as HH:mm' };
  }
  if (start === end) return { error: 'Start and end time cannot be the same' };
  const timeZone = String(o.timeZone ?? '');
  if (!isValidTimeZone(timeZone)) return { error: 'Choose a valid time zone' };
  const note = typeof o.note === 'string' ? o.note.trim().slice(0, 200) : '';

  return {
    value: {
      days: [...new Set(days as number[])].sort((a, b) => a - b),
      start,
      end,
      timeZone,
      note: note || null,
    },
  };
}

/** "Mon–Fri", "Mon, Wed, Fri", "Mon–Wed, Fri" (for log text). */
export function formatDays(days: number[]): string {
  const sorted = [...new Set(days)].sort((a, b) => a - b);
  const parts: string[] = [];
  for (let i = 0; i < sorted.length; ) {
    let j = i;
    while (j + 1 < sorted.length && sorted[j + 1] === sorted[j] + 1) j++;
    parts.push(
      j - i >= 2
        ? `${DAY_NAMES[sorted[i]]}–${DAY_NAMES[sorted[j]]}`
        : sorted.slice(i, j + 1).map(d => DAY_NAMES[d]).join(', ')
    );
    i = j + 1;
  }
  return parts.join(', ');
}

/** Short text for the activity log, e.g. "Mon–Fri 08:00–17:00 (America/Chicago)". */
export function describeOfficeHours(h: OfficeHours | null | undefined): string {
  if (!h) return 'none';
  return `${formatDays(h.days)} ${h.start}–${h.end} (${h.timeZone})`;
}

export function describeEmploymentType(t: EmploymentType | null | undefined): string {
  return t === 'full_time' ? 'Full-time' : t === 'part_time' ? 'Part-time' : 'not set';
}

function minutesOf(hhmm: string): number | null {
  const m = /^(\d{2}):(\d{2})$/.exec(hhmm);
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
}

/**
 * Hours a week the office hours add up to (overnight shifts included),
 * rounded to whole hours and kept within 1-60 as a CRM assignment allows.
 * Null when there are no usable office hours.
 */
export function weeklyHoursOf(h: OfficeHours | null | undefined): number | null {
  if (!h || h.days.length === 0) return null;
  const s = minutesOf(h.start);
  const e = minutesOf(h.end);
  if (s === null || e === null || s === e) return null;
  const perShift = e > s ? e - s : 24 * 60 - s + e;
  const hours = Math.round((perShift * new Set(h.days).size) / 60);
  return Math.min(60, Math.max(1, hours));
}
