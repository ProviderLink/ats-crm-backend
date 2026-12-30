import { Router } from 'express';
import { z } from 'zod';
import authenticate from '../../shared/middleware/authenticate';
import {
  requireAppAccess,
  requireRoles,
} from '../../shared/middleware/authorize';
import { validate } from '../../shared/validators/common.validator';
import * as controller from './dayOff.controller';
import { DAY_OFF_TYPES } from './dayOff.model';

const objectId = z.string().regex(/^[0-9a-f]{24}$/i, 'Invalid id');

const DAY_MS = 24 * 60 * 60 * 1000;

/** `to` is on or after `from`, and at most `maxDays` later. */
const inOrder =
  (maxDays: number) =>
  ({ from, to }: { from: string; to: string }) =>
    from <= to && Date.parse(to) - Date.parse(from) <= maxDays * DAY_MS;

export const dayOffSchema = z
  .object({
    type: z.enum(DAY_OFF_TYPES),
    from: z.string().date(),
    to: z.string().date(),
    /** Holidays: empty means every client. */
    clientIds: z.array(objectId).max(500).optional(),
    /** Leave and excused days. */
    candidateId: objectId.nullable().optional(),
    note: z.string().trim().min(1, 'Note is required').max(200),
  })
  .refine(inOrder(365), {
    message: 'The last day must be on or after the first, within a year',
    path: ['to'],
  })
  .refine(d => d.type === 'holiday' || !!d.candidateId, {
    message: 'Choose a VA',
    path: ['candidateId'],
  });

const rangeSchema = z
  .object({ from: z.string().date(), to: z.string().date() })
  .refine(inOrder(62), { message: 'Ask for at most two months', path: ['to'] });

const router = Router();

router.use(authenticate);
router.use(requireAppAccess('crm'));

router.get(
  '/by-assignment',
  requireRoles('admin', 'account_manager', 'client', 'va'),
  validate(rangeSchema, 'query'),
  controller.byAssignment
);

router.get('/', requireRoles('admin'), controller.list);
router.post(
  '/',
  requireRoles('admin'),
  validate(dayOffSchema),
  controller.create
);
router.patch(
  '/:id',
  requireRoles('admin'),
  validate(dayOffSchema),
  controller.update
);
router.delete('/:id', requireRoles('admin'), controller.remove);

export default router;
