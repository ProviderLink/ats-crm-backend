/**
 * The day VAs start submitting EOD reports in the CRM (company calendar).
 *
 * VAs were hired in the ATS well before that, so their assignments start
 * earlier. No report is due before this day: without it every VA would look
 * weeks behind on the first morning, and be emailed about it.
 *
 * The CRM keeps the same day in `src/lib/compliance.ts`.
 */
export const EOD_START_DAY = '2027-01-01';

/** Company-time hour a VA is emailed when today's report is missing (5 PM). */
export const EOD_REMINDER_HOUR = 17;

/** First day a report is due for an assignment that starts on `startKey`. */
export function reportsDueFrom(startKey: string): string {
  return startKey > EOD_START_DAY ? startKey : EOD_START_DAY;
}

/** Whether EOD reporting has begun by this company day. */
export function eodReportingStarted(dayKey: string): boolean {
  return dayKey >= EOD_START_DAY;
}
