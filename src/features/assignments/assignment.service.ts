import mongoose from 'mongoose';
import AppError from '../../shared/utils/AppError';
import { emitToCrm } from '../../sockets';
import { createLog } from '../activity-logs/activityLog.service';
import Application from '../applications/application.model';
import Candidate from '../candidates/candidate.model';
import Client from '../clients/client.model';
import {
  closeCheckins,
  createAssignmentReminders,
  reassignCheckins,
} from '../survey-reminders/surveyReminder.service';
import User from '../users/user.model';
import { assertSetupExists } from '../work-categories/workCategory.service';
import Assignment from './assignment.model';
import type {
  CreateAssignmentInput,
  IAssignment,
  UpdateAssignmentInput,
} from './assignment.types';

export const getAllAssignments = async (filters: {
  candidateId?: string;
  clientId?: string;
  accountManagerId?: string;
  status?: string;
  page?: number;
  limit?: number;
}): Promise<{
  assignments: IAssignment[];
  total: number;
  page: number;
  limit: number;
  totalPages: number;
}> => {
  const {
    candidateId,
    clientId,
    accountManagerId,
    status,
    page = 1,
    limit = 20,
  } = filters;
  const query: Record<string, unknown> = {};

  if (candidateId !== undefined)
    query['candidateId'] = new mongoose.Types.ObjectId(candidateId);
  if (clientId !== undefined)
    query['clientId'] = new mongoose.Types.ObjectId(clientId);
  if (accountManagerId !== undefined)
    query['accountManagerId'] = new mongoose.Types.ObjectId(accountManagerId);
  if (status !== undefined) query['status'] = status;

  const skip = (page - 1) * limit;
  const [rawAssignments, total] = await Promise.all([
    Assignment.find(query).sort({ createdAt: -1 }).skip(skip).limit(limit),
    Assignment.countDocuments(query),
  ]);

  const clientIds = [...new Set(rawAssignments.map(a => String(a.clientId)))];
  const amIds = [
    ...new Set(rawAssignments.map(a => String(a.accountManagerId))),
  ];
  const candidateIds = [
    ...new Set(rawAssignments.map(a => String(a.candidateId))),
  ];

  const [clientDocs, amDocs, candidateDocs] = await Promise.all([
    clientIds.length > 0
      ? Client.find({ _id: { $in: clientIds } }).select('companyName')
      : [],
    amIds.length > 0
      ? User.find({ _id: { $in: amIds } }).select('firstName lastName email')
      : [],
    candidateIds.length > 0
      ? Candidate.find({ _id: { $in: candidateIds } }).select(
          'firstName lastName'
        )
      : [],
  ]);

  const clientNameMap: Record<string, string> = Object.fromEntries(
    clientDocs.map(c => [String(c._id), String((c as any).companyName ?? '')])
  );
  const amNameMap: Record<string, string> = Object.fromEntries(
    amDocs.map(u => [
      String(u._id),
      `${(u as any).firstName ?? ''} ${(u as any).lastName ?? ''}`.trim(),
    ])
  );
  const amEmailMap: Record<string, string> = Object.fromEntries(
    amDocs.map(u => [String(u._id), String((u as any).email ?? '')])
  );
  const candidateNameMap: Record<string, string> = Object.fromEntries(
    candidateDocs.map(c => [
      String(c._id),
      `${(c as any).firstName ?? ''} ${(c as any).lastName ?? ''}`.trim(),
    ])
  );

  return {
    assignments: rawAssignments.map(a => ({
      ...a.toSafeObject(),
      companyName: clientNameMap[String(a.clientId)] ?? '',
      accountManagerName: amNameMap[String(a.accountManagerId)] ?? '',
      accountManagerEmail: amEmailMap[String(a.accountManagerId)] ?? '',
      candidateName: candidateNameMap[String(a.candidateId)] ?? '',
    })),
    total,
    page,
    limit,
    totalPages: Math.ceil(total / limit),
  };
};

export const getAssignmentById = async (id: string): Promise<IAssignment> => {
  const assignment = await Assignment.findById(id);
  if (!assignment)
    throw new AppError(404, 'ASSIGNMENT_NOT_FOUND', 'Assignment not found');
  const [client, candidate] = await Promise.all([
    Client.findById(assignment.clientId).select('companyName'),
    Candidate.findById(assignment.candidateId).select('firstName lastName'),
  ]);
  return {
    ...assignment.toSafeObject(),
    companyName: client?.companyName ?? '',
    candidateName:
      `${candidate?.firstName ?? ''} ${candidate?.lastName ?? ''}`.trim(),
  };
};

/** The same ids, in any order. */
const sameIds = (a: unknown[], b: unknown[]): boolean =>
  a.map(String).sort().join() === b.map(String).sort().join();

/** The account manager must be an active CRM user who can manage assignments. */
const assertValidAccountManager = async (id: string): Promise<void> => {
  const manager = await User.findById(id).select('roles isActive');
  const valid =
    manager &&
    manager.isActive &&
    (manager.roles.includes('account_manager') ||
      manager.roles.includes('admin'));
  if (!valid) {
    throw new AppError(
      400,
      'VALIDATION_ERROR',
      'Account manager must be an active account manager or admin'
    );
  }
};

/**
 * A VA can only be assigned to a client they were hired for in the ATS, and
 * only once at a time: a second open (active or on hold) assignment for the
 * same VA and client would double their hours, reminders and reviews.
 * Returns the hire the assignment belongs to.
 */
async function assertCanAssign(
  candidateId: string,
  clientId: string
): Promise<{ applicationId: mongoose.Types.ObjectId }> {
  const candidate = new mongoose.Types.ObjectId(candidateId);
  const client = new mongoose.Types.ObjectId(clientId);

  // The latest hire, which is also the one the CRM form fills in from.
  const hired = await Application.findOne({
    candidateId: candidate,
    clientId: client,
    phase: 'hired',
  })
    .sort({ hiredAt: -1 })
    .select('_id');
  if (!hired) {
    throw new AppError(
      400,
      'VA_NOT_HIRED_FOR_CLIENT',
      'This VA is not hired for this client in the ATS. Hire them on one of the client’s jobs first.'
    );
  }

  const open = await Assignment.exists({
    candidateId: candidate,
    clientId: client,
    status: { $in: ['active', 'on_hold'] },
  });
  if (open) {
    throw new AppError(
      409,
      'ASSIGNMENT_EXISTS',
      'This VA already has an open assignment with this client. Edit that one, or end it first.'
    );
  }
  return { applicationId: hired._id as mongoose.Types.ObjectId };
}

export const createAssignment = async (
  input: CreateAssignmentInput,
  createdBy: string
): Promise<IAssignment> => {
  const candidate = await Candidate.findById(input.candidateId);
  if (!candidate)
    throw new AppError(404, 'CANDIDATE_NOT_FOUND', 'Candidate not found');

  const client = await Client.findById(input.clientId);
  if (!client) throw new AppError(404, 'CLIENT_NOT_FOUND', 'Client not found');
  if (client.status !== 'active') {
    throw new AppError(
      400,
      'CLIENT_NOT_ACTIVE',
      'This client is not active in the ATS'
    );
  }
  if (candidate.eligibilityStatus === 'permanently_ineligible') {
    throw new AppError(
      400,
      'VA_HAS_LEFT',
      'This VA is marked ineligible in the ATS'
    );
  }

  const { applicationId } = await assertCanAssign(
    input.candidateId,
    input.clientId
  );
  await assertValidAccountManager(input.accountManagerId);
  if (input.endDate && new Date(input.endDate) < new Date(input.startDate)) {
    throw new AppError(
      400,
      'VALIDATION_ERROR',
      'End date cannot be before the start date'
    );
  }

  await assertSetupExists(input);

  const assignment = await Assignment.create({
    candidateId: new mongoose.Types.ObjectId(input.candidateId),
    clientId: new mongoose.Types.ObjectId(input.clientId),
    applicationId,
    serviceType: input.serviceType,
    roleTypeId: input.roleTypeId ?? null,
    extraCategoryIds: input.extraCategoryIds ?? [],
    hiddenCategoryIds: input.hiddenCategoryIds ?? [],
    weeklyHours: input.weeklyHours ?? 40,
    status: input.status ?? 'active',
    startDate: new Date(input.startDate),
    endDate: input.endDate ? new Date(input.endDate) : null,
    accountManagerId: new mongoose.Types.ObjectId(input.accountManagerId),
    notes: input.notes ?? null,
    createdBy: new mongoose.Types.ObjectId(createdBy),
  });

  createAssignmentReminders(
    assignment._id.toString(),
    new Date(input.startDate),
    input.accountManagerId
  );

  createLog({
    action: 'created',
    resourceType: 'assignment',
    resourceId: assignment._id.toString(),
    relatedType: 'candidate',
    relatedId: input.candidateId,
    performedBy: createdBy,
  });

  const result = assignment.toSafeObject();
  emitToCrm('assignments', 'assignment:created', result);
  return result;
};

export const updateAssignment = async (
  id: string,
  input: UpdateAssignmentInput,
  updatedBy: string,
  userRoles: string[] = []
): Promise<IAssignment> => {
  const assignment = await Assignment.findById(id);
  if (!assignment)
    throw new AppError(404, 'ASSIGNMENT_NOT_FOUND', 'Assignment not found');

  // Account managers can only manage assignments they are assigned to
  if (
    !userRoles.includes('admin') &&
    userRoles.includes('account_manager') &&
    String(assignment.accountManagerId) !== updatedBy
  ) {
    throw new AppError(
      403,
      'FORBIDDEN',
      'You can only manage assignments assigned to you'
    );
  }

  if (assignment.status === 'ended') {
    throw new AppError(
      400,
      'VALIDATION_ERROR',
      'Cannot update an ended assignment'
    );
  }

  const changes: string[] = [];

  if (
    input.serviceType !== undefined &&
    input.serviceType !== assignment.serviceType
  ) {
    changes.push(
      `Service type changed from "${assignment.serviceType}" to "${input.serviceType}"`
    );
    assignment.serviceType = input.serviceType;
  } else if (input.serviceType !== undefined) {
    assignment.serviceType = input.serviceType;
  }
  await assertSetupExists(input);
  if (
    input.roleTypeId !== undefined &&
    input.roleTypeId !== (assignment.roleTypeId ? String(assignment.roleTypeId) : null)
  ) {
    changes.push('Role type changed');
    assignment.set('roleTypeId', input.roleTypeId);
  }
  for (const field of ['extraCategoryIds', 'hiddenCategoryIds'] as const) {
    const next = input[field];
    if (!next || sameIds(next, assignment[field])) continue;
    changes.push(
      field === 'extraCategoryIds'
        ? 'Extra work categories changed'
        : 'Hidden work categories changed'
    );
    assignment.set(field, next);
  }
  if (
    input.weeklyHours !== undefined &&
    input.weeklyHours !== assignment.weeklyHours
  ) {
    changes.push(`Weekly hours changed to ${input.weeklyHours}`);
    assignment.weeklyHours = input.weeklyHours;
  }
  if (input.startDate !== undefined) {
    changes.push('Start date updated');
    assignment.startDate = new Date(input.startDate);
  }
  if (input.endDate !== undefined) {
    changes.push(input.endDate ? 'End date updated' : 'End date removed');
    assignment.endDate = input.endDate ? new Date(input.endDate) : null;
  }
  let managerChanged = false;
  if (
    input.accountManagerId !== undefined &&
    String(assignment.accountManagerId) !== input.accountManagerId
  ) {
    await assertValidAccountManager(input.accountManagerId);
    changes.push('Account manager changed');
    managerChanged = true;
    assignment.accountManagerId = new mongoose.Types.ObjectId(
      input.accountManagerId
    );
  } else if (input.accountManagerId !== undefined) {
    assignment.accountManagerId = new mongoose.Types.ObjectId(
      input.accountManagerId
    );
  }
  if (input.notes !== undefined) {
    changes.push('Notes updated');
    assignment.notes = input.notes ?? null;
  }
  if (input.status !== undefined && input.status !== assignment.status) {
    changes.push(
      `Status changed from "${assignment.status}" to "${input.status}"`
    );
    assignment.status = input.status;
  } else if (input.status !== undefined) {
    assignment.status = input.status;
  }

  assignment.updatedBy = new mongoose.Types.ObjectId(updatedBy);
  await assignment.save();
  if (managerChanged) {
    await reassignCheckins(id, String(assignment.accountManagerId));
  }
  if (assignment.status === 'ended') await closeCheckins(id);

  createLog({
    action: 'updated',
    resourceType: 'assignment',
    resourceId: id,
    relatedType: 'candidate',
    relatedId: String(assignment.candidateId),
    metadata: changes.length > 0 ? { changes } : {},
    performedBy: updatedBy,
  });

  const result = assignment.toSafeObject();
  emitToCrm('assignments', 'assignment:updated', result);
  return result;
};

export const endAssignment = async (
  id: string,
  updatedBy: string,
  userRoles: string[] = []
): Promise<IAssignment> => {
  const assignment = await Assignment.findById(id);
  if (!assignment)
    throw new AppError(404, 'ASSIGNMENT_NOT_FOUND', 'Assignment not found');

  // Account managers can only manage assignments they are assigned to
  if (
    !userRoles.includes('admin') &&
    userRoles.includes('account_manager') &&
    String(assignment.accountManagerId) !== updatedBy
  ) {
    throw new AppError(
      403,
      'FORBIDDEN',
      'You can only manage assignments assigned to you'
    );
  }

  if (assignment.status === 'ended') {
    throw new AppError(400, 'VALIDATION_ERROR', 'Assignment is already ended');
  }

  assignment.status = 'ended';
  if (!assignment.endDate) assignment.endDate = new Date();
  assignment.updatedBy = new mongoose.Types.ObjectId(updatedBy);
  await assignment.save();
  await closeCheckins(id);

  createLog({
    action: 'ended',
    resourceType: 'assignment',
    resourceId: id,
    performedBy: updatedBy,
  });

  const result = assignment.toSafeObject();
  emitToCrm('assignments', 'assignment:updated', result);
  return result;
};

export const updateAssignmentStatus = async (
  id: string,
  status: 'active' | 'on_hold',
  updatedBy: string
): Promise<IAssignment> => {
  const assignment = await Assignment.findById(id);
  if (!assignment)
    throw new AppError(404, 'ASSIGNMENT_NOT_FOUND', 'Assignment not found');

  if (assignment.status === 'ended') {
    throw new AppError(
      400,
      'VALIDATION_ERROR',
      'Cannot change status of ended assignment'
    );
  }

  const previousStatus = assignment.status;
  assignment.status = status;
  assignment.updatedBy = new mongoose.Types.ObjectId(updatedBy);
  await assignment.save();

  createLog({
    action: 'status_changed',
    resourceType: 'assignment',
    resourceId: id,
    relatedType: 'candidate',
    relatedId: String(assignment.candidateId),
    metadata: { from: previousStatus, to: status },
    performedBy: updatedBy,
  });

  const result = assignment.toSafeObject();
  emitToCrm('assignments', 'assignment:updated', result);
  return result;
};
