import { Request, Response } from 'express';
import AppError from '../../shared/utils/AppError';
import catchAsync from '../../shared/utils/catchAsync';
import logger from '../../shared/utils/logger';
import { sendSuccess } from '../../shared/utils/response';
import * as applicationService from './application.service';
import {
  assignedCandidateIds,
  inScope,
} from '../../shared/utils/candidateScope';

const APPLICATION_NOT_FOUND = {
  code: 'APPLICATION_NOT_FOUND',
  message: 'Application not found',
};

export const getCandidateCountsByJob = catchAsync(
  async (req: Request, res: Response) => {
    // A restricted user (interviewer) only counts their assigned candidates.
    const counts = await applicationService.getCandidateCountsByJob(
      await assignedCandidateIds(req.user!)
    );
    sendSuccess(res, counts, 'Candidate counts retrieved');
  }
);

export const getAllApplications = catchAsync(
  async (req: Request, res: Response) => {
    const { jobId, candidateId, clientId, phase, page, limit } =
      req.query as Record<string, string | undefined>;

    logger.info('GET /applications query', {
      jobId,
      candidateId,
      clientId,
      phase,
      page,
      limit,
    });

    // A restricted user (interviewer) only sees their assigned candidates.
    const scope = await assignedCandidateIds(req.user!);

    const result = await applicationService.getAllApplications({
      jobId,
      candidateId,
      candidateIds: scope,
      clientId,
      phase,
      page: page !== undefined ? Number(page) : undefined,
      limit: limit !== undefined ? Number(limit) : undefined,
    });

    logger.info(
      `GET /applications result: ${result.total} total, returning ${result.applications.length}`
    );

    sendSuccess(res, result.applications, 'Applications retrieved', 200, {
      total: result.total,
      page: result.page,
      limit: result.limit,
      totalPages: result.totalPages,
    });
  }
);

export const getApplicationById = catchAsync(
  async (req: Request, res: Response) => {
    const { id } = req.params;
    const application = await applicationService.getApplicationById(id);
    if (!inScope(await assignedCandidateIds(req.user!), application.candidateId)) {
      throw new AppError(
        404,
        APPLICATION_NOT_FOUND.code,
        APPLICATION_NOT_FOUND.message
      );
    }
    sendSuccess(res, application, 'Application retrieved', 200);
  }
);

export const approveApplication = catchAsync(
  async (req: Request, res: Response) => {
    const { id } = req.params;
    const approvedBy = req.user!._id;
    const application = await applicationService.approveApplication(id, {
      approvedBy,
    });
    sendSuccess(res, application, 'Application approved', 200);
  }
);

export const rejectApplication = catchAsync(
  async (req: Request, res: Response) => {
    const { id } = req.params;
    const { reason, rejectionReasonId, destination, internalNotes } =
      req.body ?? {};
    const rejectedBy = req.user!._id;
    const application = await applicationService.rejectApplication(id, {
      rejectedBy,
      reason,
      rejectionReasonId,
      destination,
      internalNotes,
    });
    sendSuccess(res, application, 'Application rejected', 200);
  }
);

export const moveToTalentPool = catchAsync(
  async (req: Request, res: Response) => {
    const { id } = req.params;
    const { notes } = req.body ?? {};
    const movedBy = req.user!._id;
    const application = await applicationService.moveToTalentPool(id, {
      movedBy,
      notes,
    });
    sendSuccess(res, application, 'Candidate moved to Talent Pool', 200);
  }
);

export const moveStage = catchAsync(async (req: Request, res: Response) => {
  const { id } = req.params;
  const { stageId } = req.body;
  const movedBy = req.user!._id;
  const application = await applicationService.moveStage(id, {
    stageId,
    movedBy,
  });
  sendSuccess(res, application, 'Stage updated', 200);
});

export const hireApplication = catchAsync(
  async (req: Request, res: Response) => {
    const { id } = req.params;
    const hiredBy = req.user!._id;
    const application = await applicationService.hireApplication(id, {
      hiredBy,
    });
    sendSuccess(res, application, 'Candidate hired successfully', 200);
  }
);

export const updateHireDate = catchAsync(
  async (req: Request, res: Response) => {
    const application = await applicationService.updateHireDate(
      req.params.id,
      req.body.hiredAt,
      req.user!._id
    );
    sendSuccess(res, application, 'Hire date updated', 200);
  }
);

export const updateWorkSchedule = catchAsync(
  async (req: Request, res: Response) => {
    const application = await applicationService.updateWorkSchedule(
      req.params.id,
      req.body,
      req.user!._id
    );
    sendSuccess(res, application, 'Work schedule updated', 200);
  }
);

export const updateNotes = catchAsync(async (req: Request, res: Response) => {
  const { id } = req.params;
  const { notes } = req.body;
  const updatedBy = req.user!._id;
  const application = await applicationService.updateApplicationNotes(
    id,
    notes,
    updatedBy
  );
  sendSuccess(res, application, 'Notes updated', 200);
});
