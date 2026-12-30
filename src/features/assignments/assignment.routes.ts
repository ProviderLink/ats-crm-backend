import { Router } from 'express';
import { z } from 'zod';
import authenticate from '../../shared/middleware/authenticate';
import {
  requireAppAccess,
  requireRoles,
} from '../../shared/middleware/authorize';
import { validate } from '../../shared/validators/common.validator';
import * as assignmentController from './assignment.controller';

const objectId = z.string().regex(/^[0-9a-f]{24}$/i, 'Invalid id');

/** The type of VA, and the categories that differ for this client. */
const categorySetup = {
  roleTypeId: objectId.nullable().optional(),
  extraCategoryIds: z.array(objectId).max(200).optional(),
  hiddenCategoryIds: z.array(objectId).max(200).optional(),
};

const createAssignmentSchema = z.object({
  candidateId: z.string(),
  clientId: z.string(),
  serviceType: z.string().min(1).max(100),
  ...categorySetup,
  weeklyHours: z.number().min(1).max(60).optional(),
  startDate: z.string().date(),
  endDate: z.string().date().optional().nullable(),
  accountManagerId: z.string(),
  status: z.enum(['active', 'on_hold', 'ended']).optional(),
  jobId: z.string().optional(),
  notes: z.string().optional().nullable(),
});

const updateAssignmentSchema = z.object({
  serviceType: z.string().min(1).max(100).optional(),
  ...categorySetup,
  weeklyHours: z.number().min(1).max(60).optional(),
  startDate: z.string().date().optional(),
  endDate: z.string().date().optional().nullable(),
  accountManagerId: z.string().optional(),
  status: z.enum(['active', 'on_hold', 'ended']).optional(),
  notes: z.string().optional().nullable(),
});

const router = Router();

router.use(authenticate);
router.use(requireAppAccess('crm'));

router.get(
  '/',
  requireRoles('admin', 'account_manager', 'client', 'va'),
  assignmentController.getAllAssignments
);

// Creating, editing and ending an assignment are admin-only for now; account
// managers can read the ones they manage.
router.post(
  '/',
  requireRoles('admin'),
  validate(createAssignmentSchema),
  assignmentController.createAssignment
);

router.get(
  '/:id',
  requireRoles('admin', 'account_manager', 'client', 'va'),
  assignmentController.getAssignmentById
);

// The VA's own list of tasks to pick from in Log Work.
router.get(
  '/:id/tasks',
  requireRoles('va'),
  assignmentController.getAssignmentTasks
);

router.patch(
  '/:id',
  requireRoles('admin'),
  validate(updateAssignmentSchema),
  assignmentController.updateAssignment
);

router.delete(
  '/:id',
  requireRoles('admin'),
  assignmentController.endAssignment
);

export default router;
