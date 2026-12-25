import DayOff, { type IDayOffDocument } from './dayOff.model';

export type DayOffRecord = Pick<
  IDayOffDocument,
  'type' | 'from' | 'to' | 'clientIds' | 'candidateId'
>;

/** An assignment, as far as days off are concerned. */
export interface OffFor {
  candidateId: unknown;
  clientId: unknown;
}

/** Whether a day off covers this VA and client. */
export const appliesTo = (record: DayOffRecord, a: OffFor): boolean =>
  record.type === 'holiday'
    ? record.clientIds.length === 0 ||
      record.clientIds.some(id => String(id) === String(a.clientId))
    : String(record.candidateId) === String(a.candidateId);

export interface DaysOff {
  /** No report is due from this assignment on this company day. */
  isOff(assignment: OffFor, dayKey: string): boolean;
  /** A holiday for every client. */
  isOffForAll(dayKey: string): boolean;
}

export function daysOffFrom(records: DayOffRecord[]): DaysOff {
  const on = (dayKey: string) =>
    records.filter(r => r.from <= dayKey && dayKey <= r.to);
  return {
    isOff: (assignment, dayKey) =>
      on(dayKey).some(r => appliesTo(r, assignment)),
    isOffForAll: dayKey =>
      on(dayKey).some(r => r.type === 'holiday' && r.clientIds.length === 0),
  };
}

/** The days off touching a range of company days, both ends included. */
export async function loadDaysOff(from: string, to: string): Promise<DaysOff> {
  return daysOffFrom(
    await DayOff.find({ from: { $lte: to }, to: { $gte: from } })
  );
}
