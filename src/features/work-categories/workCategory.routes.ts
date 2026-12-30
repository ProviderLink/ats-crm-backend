import { Router } from 'express';
import { z } from 'zod';
import authenticate from '../../shared/middleware/authenticate';
import {
  requireAppAccess,
  requireRoles,
} from '../../shared/middleware/authorize';
import { validate } from '../../shared/validators/common.validator';
import * as controller from './workCategory.controller';
import { CATEGORY_SCOPES } from './workCategory.model';

const objectId = z.string().regex(/^[0-9a-f]{24}$/i, 'Invalid id');
const name = z.string().trim().min(1, 'Name is required').max(100);

export const workCategorySchema = z
  .object({
    name,
    scope: z.enum(CATEGORY_SCOPES),
    /** For the scope `roles`. */
    roleTypeIds: z.array(objectId).max(200).default([]),
  })
  .refine(c => c.scope !== 'roles' || c.roleTypeIds.length > 0, {
    message: 'Choose at least one role type',
    path: ['roleTypeIds'],
  });

const roleTypeSchema = z.object({ name });

const router = Router();

router.use(authenticate);
router.use(requireAppAccess('crm'));

router.get(
  '/for-assignment/:assignmentId',
  requireRoles('va'),
  controller.listForAssignment
);

router.post(
  '/role-types',
  requireRoles('admin'),
  validate(roleTypeSchema),
  controller.createRoleType
);
router.patch(
  '/role-types/:id',
  requireRoles('admin'),
  validate(roleTypeSchema),
  controller.updateRoleType
);
router.delete(
  '/role-types/:id',
  requireRoles('admin'),
  controller.removeRoleType
);

router.get('/', requireRoles('admin'), controller.list);
router.post(
  '/',
  requireRoles('admin'),
  validate(workCategorySchema),
  controller.create
);
router.patch(
  '/:id',
  requireRoles('admin'),
  validate(workCategorySchema),
  controller.update
);
router.delete('/:id', requireRoles('admin'), controller.remove);

export default router;
