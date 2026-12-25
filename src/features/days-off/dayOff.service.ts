import mongoose from 'mongoose';
import AppError from '../../shared/utils/AppError';
import { getCompanyTodayKey } from '../../shared/utils/companyDay';
import { scopeListFilters, type CrmActor } from '../../shared/utils/crmScope';
import logger from '../../shared/utils/logger';
import { addDaysToDateKey } from '../../shared/utils/timezone';
import { createLog } from '../activity-logs/activityLog.service';
import Assignment from '../assignments/assignment.model';
import { isAccountManagerOnly } from '../assignments/assignmentScope';
import Candidate from '../candidates/candidate.model';
import Client from '../clients/client.model';
import { refreshScorecards } from '../scorecards/scorecard.service';
import DayOff, {
  type DayOffType,
  type IDayOffDocument,
} from './dayOff.model';
import { appliesTo, loadDaysOff, type DayOffRecord } from './daysOff';

export interface DayOffInput {
  type: DayOffType;
  from: string;
  to: string;
  clientIds?: string[];
  candidateId?: string | null;
  note?: string;
}

interface Named {
  _id: string;
  name: string;
}

export interface DayOffView {
  _id: string;
  type: DayOffType;
  from: string;
  to: string;
  clients: Named[];
  va: Named | null;
  note: string;
}

const byName = (a: Named, b: Named) => a.name.localeCompare(b.name);

/**
 * The days off, latest first, and who one can be set for: the VAs and clients
 * with an open assignment, plus any already chosen.
 */
export async function listDaysOff(): Promise<{
  daysOff: DayOffView[];
  clients: Named[];
  vas: Named[];
}> {
  const [records, open] = await Promise.all([
    DayOff.find().sort({ from: -1, createdAt: -1 }),
    Assignment.find({ status: { $in: ['active', 'on_hold'] } }).select(
      'candidateId clientId'
    ),
  ]);
  const [candidates, clientDocs] = await Promise.all([
    Candidate.find({
      _id: {
        $in: [
          ...open.map(a => a.candidateId),
          ...records.flatMap(r => r.candidateId ?? []),
        ],
      },
    }).select('firstName lastName'),
    Client.find({
      _id: {
        $in: [
          ...open.map(a => a.clientId),
          ...records.flatMap(r => r.clientIds),
        ],
      },
    }).select('companyName'),
  ]);
  const vas = candidates
    .map(c => ({ _id: String(c._id), name: `${c.firstName} ${c.lastName}`.trim() }))
    .sort(byName);
  const clients = clientDocs
    .map(c => ({ _id: String(c._id), name: c.companyName }))
    .sort(byName);

  return {
    daysOff: records.map(r => ({
      _id: String(r._id),
      type: r.type,
      from: r.from,
      to: r.to,
      clients: r.clientIds.map(
        id =>
          clients.find(c => c._id === String(id)) ?? {
            _id: String(id),
            name: 'Deleted client',
          }
      ),
      va: r.candidateId
        ? (vas.find(v => v._id === String(r.candidateId)) ?? {
            _id: String(r.candidateId),
            name: 'Deleted VA',
          })
        : null,
      note: r.note,
    })),
    clients,
    vas,
  };
}

/**
 * The caller's active assignments that are off in a range, with the days. It
 * says nothing about why: leave is between the VA and the company.
 */
export async function daysOffByAssignment(
  from: string,
  to: string,
  actor: CrmActor & { _id: string }
): Promise<Record<string, string[]>> {
  const { candidateId, clientId } = scopeListFilters(actor, {});
  const [assignments, daysOff] = await Promise.all([
    Assignment.find({
      status: 'active',
      ...(candidateId && { candidateId }),
      ...(clientId && { clientId }),
      ...(isAccountManagerOnly(actor) && { accountManagerId: actor._id }),
    }).select('candidateId clientId'),
    loadDaysOff(from, to),
  ]);
  const result: Record<string, string[]> = {};
  for (const assignment of assignments) {
    const days: string[] = [];
    for (let day = from; day <= to; day = addDaysToDateKey(day, 1)) {
      if (daysOff.isOff(assignment, day)) days.push(day);
    }
    if (days.length > 0) result[String(assignment._id)] = days;
  }
  return result;
}

/** What is stored: only the fields that belong to the type, and real people. */
async function toRecord(input: DayOffInput) {
  const isHoliday = input.type === 'holiday';
  const clientIds = isHoliday ? [...new Set(input.clientIds ?? [])] : [];
  const candidateId = isHoliday ? null : (input.candidateId ?? null);

  if (
    clientIds.length > 0 &&
    (await Client.countDocuments({ _id: { $in: clientIds } })) !==
      clientIds.length
  ) {
    throw new AppError(404, 'CLIENT_NOT_FOUND', 'Client not found');
  }
  if (candidateId && !(await Candidate.exists({ _id: candidateId }))) {
    throw new AppError(404, 'CANDIDATE_NOT_FOUND', 'VA not found');
  }
  return {
    type: input.type,
    from: input.from,
    to: input.to,
    clientIds: clientIds.map(id => new mongoose.Types.ObjectId(id)),
    candidateId: candidateId ? new mongoose.Types.ObjectId(candidateId) : null,
    note: input.note ?? '',
  };
}

/**
 * A day already past may be in a scorecard, so those are worked out again. In
 * the background: the day off itself is saved either way.
 */
async function refreshAffected(records: DayOffRecord[]): Promise<void> {
  try {
    const today = await getCompanyTodayKey();
    for (const record of records) {
      if (record.from > today) continue;
      await refreshScorecards(record.from, record.to, a => appliesTo(record, a));
    }
  } catch (error) {
    logger.error('Failed to refresh scorecards after a day off changed', {
      error: (error as Error).message,
    });
  }
}

const log = (
  action: 'created' | 'updated' | 'deleted',
  record: IDayOffDocument,
  performedBy: string
) =>
  createLog({
    action,
    resourceType: 'settings',
    resourceId: String(record._id),
    metadata: {
      setting: 'day_off',
      type: record.type,
      from: record.from,
      to: record.to,
    },
    performedBy,
  });

/** A copy, so the old version is still known after a change. */
const snapshot = (r: IDayOffDocument): DayOffRecord => ({
  type: r.type,
  from: r.from,
  to: r.to,
  clientIds: [...r.clientIds],
  candidateId: r.candidateId,
});

async function findDayOff(id: string): Promise<IDayOffDocument> {
  const record = await DayOff.findById(id);
  if (!record)
    throw new AppError(404, 'DAY_OFF_NOT_FOUND', 'Day off not found');
  return record;
}

export async function createDayOff(
  input: DayOffInput,
  createdBy: string
): Promise<{ _id: string }> {
  const record = await DayOff.create(await toRecord(input));
  log('created', record, createdBy);
  void refreshAffected([snapshot(record)]);
  return { _id: String(record._id) };
}

export async function updateDayOff(
  id: string,
  input: DayOffInput,
  updatedBy: string
): Promise<{ _id: string }> {
  const record = await findDayOff(id);
  const before = snapshot(record);
  record.set(await toRecord(input));
  await record.save();
  log('updated', record, updatedBy);
  void refreshAffected([before, snapshot(record)]);
  return { _id: id };
}

export async function deleteDayOff(
  id: string,
  deletedBy: string
): Promise<void> {
  const record = await findDayOff(id);
  await record.deleteOne();
  log('deleted', record, deletedBy);
  void refreshAffected([snapshot(record)]);
}
