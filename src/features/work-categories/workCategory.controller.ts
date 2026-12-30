import { Request, Response } from 'express';
import catchAsync from '../../shared/utils/catchAsync';
import { sendSuccess } from '../../shared/utils/response';
import * as service from './workCategory.service';

export const list = catchAsync(async (_req: Request, res: Response) => {
  sendSuccess(res, await service.listWorkCategories(), 'Categories retrieved');
});

export const listForAssignment = catchAsync(
  async (req: Request, res: Response) => {
    const names = await service.categoryNamesForAssignment(
      req.params.assignmentId,
      req.user!
    );
    sendSuccess(res, names, 'Categories retrieved');
  }
);

export const create = catchAsync(async (req: Request, res: Response) => {
  const category = await service.createWorkCategory(req.body, req.user!._id);
  sendSuccess(res, category, 'Category added', 201);
});

export const update = catchAsync(async (req: Request, res: Response) => {
  const category = await service.updateWorkCategory(
    req.params.id,
    req.body,
    req.user!._id
  );
  sendSuccess(res, category, 'Category updated');
});

export const createRoleType = catchAsync(
  async (req: Request, res: Response) => {
    const roleType = await service.saveRoleType(req.body.name, req.user!._id);
    sendSuccess(res, roleType, 'Role type added', 201);
  }
);

export const updateRoleType = catchAsync(
  async (req: Request, res: Response) => {
    const roleType = await service.saveRoleType(
      req.body.name,
      req.user!._id,
      req.params.id
    );
    sendSuccess(res, roleType, 'Role type updated');
  }
);

export const removeRoleType = catchAsync(
  async (req: Request, res: Response) => {
    await service.deleteRoleType(req.params.id, req.user!._id);
    sendSuccess(res, { deleted: true }, 'Role type removed');
  }
);

export const remove = catchAsync(async (req: Request, res: Response) => {
  await service.deleteWorkCategory(req.params.id, req.user!._id);
  sendSuccess(res, { deleted: true }, 'Category removed');
});
