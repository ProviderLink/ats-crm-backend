import { Router } from 'express';
import { z } from 'zod';
import authenticate from '../../shared/middleware/authenticate';
import {
  requireAppAccess,
  requireRoles,
} from '../../shared/middleware/authorize';
import { validate } from '../../shared/validators/common.validator';
import * as controller from './workCategory.controller';

/** `roles` empty means every role. */
const workCategorySchema = z.object({
  name: z.string().trim().min(1, 'Name is required').max(100),
  roles: z.array(z.string().trim().min(1).max(100)).max(200),
});

const router = Router();

router.use(authenticate);
router.use(requireAppAccess('crm'));

router.get(
  '/for-assignment/:assignmentId',
  requireRoles('va'),
  controller.listForAssignment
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
