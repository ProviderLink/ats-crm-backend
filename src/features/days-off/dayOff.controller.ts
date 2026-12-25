import { Request, Response } from 'express';
import catchAsync from '../../shared/utils/catchAsync';
import { sendSuccess } from '../../shared/utils/response';
import * as service from './dayOff.service';

export const list = catchAsync(async (_req: Request, res: Response) => {
  sendSuccess(res, await service.listDaysOff(), 'Days off retrieved');
});

export const byAssignment = catchAsync(async (req: Request, res: Response) => {
  const { from, to } = req.query as { from: string; to: string };
  const days = await service.daysOffByAssignment(from, to, req.user!);
  sendSuccess(res, days, 'Days off retrieved');
});

export const create = catchAsync(async (req: Request, res: Response) => {
  const dayOff = await service.createDayOff(req.body, req.user!._id);
  sendSuccess(res, dayOff, 'Day off added', 201);
});

export const update = catchAsync(async (req: Request, res: Response) => {
  const dayOff = await service.updateDayOff(
    req.params.id,
    req.body,
    req.user!._id
  );
  sendSuccess(res, dayOff, 'Day off updated');
});

export const remove = catchAsync(async (req: Request, res: Response) => {
  await service.deleteDayOff(req.params.id, req.user!._id);
  sendSuccess(res, { deleted: true }, 'Day off removed');
});
