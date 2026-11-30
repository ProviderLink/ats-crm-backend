import { Request, Response } from 'express';
import catchAsync from '../../shared/utils/catchAsync';
import {
  assertOneOf,
  isInterviewerOnly,
} from '../../shared/utils/interviewerScope';
import { sendSuccess } from '../../shared/utils/response';
import {
  assertCandidateVisible,
  assignedCandidateIds,
  inScope,
} from '../../shared/utils/candidateScope';
import AppError from '../../shared/utils/AppError';
import {
  createScorecard,
  getScorecardById,
  getScorecardsByCandidate,
  getTagSuggestions as fetchTagSuggestions,
  updateScorecard,
} from './interview-scorecard.service';

// POST /api/v1/ats/interview-scorecards
export const createInterviewScorecard = catchAsync(
  async (req: Request, res: Response) => {
    const createdBy = req.user!._id;
    // interviewerId defaults to the logged-in user when the client omits it
    // (J2: encoding the "log on behalf of another interviewer" capability).
    const body = req.body;
    // A restricted user may only score a candidate assigned to them.
    await assertCandidateVisible(req.user!, body.candidateId);
    // An interviewer-only user logs scorecards for themselves only.
    const interviewerId = isInterviewerOnly(req)
      ? createdBy
      : (body.interviewerId ?? createdBy);

    const scorecard = await createScorecard(
      {
        ...body,
        interviewerId,
      },
      createdBy
    );

    sendSuccess(res, scorecard, 'Interview scorecard created', 201);
  }
);

// GET /api/v1/ats/interview-scorecards?candidateId=&page=&limit=
// candidateId is REQUIRED — see J4 override; the route validator enforces this.
export const listInterviewScorecards = catchAsync(
  async (req: Request, res: Response) => {
    const { candidateId, page, limit } = req.query as Record<
      string,
      string | undefined
    >;

    // A restricted user (interviewer) only sees their assigned candidates.
    await assertCandidateVisible(req.user!, candidateId);

    const result = await getScorecardsByCandidate(candidateId!, {
      page: page !== undefined ? Number(page) : undefined,
      limit: limit !== undefined ? Number(limit) : undefined,
    });

    sendSuccess(res, result.scorecards, 'Interview scorecards retrieved', 200, {
      total: result.total,
      page: result.page,
      limit: result.limit,
      totalPages: result.totalPages,
    });
  }
);

// GET /api/v1/ats/interview-scorecards/:id
export const getInterviewScorecard = catchAsync(
  async (req: Request, res: Response) => {
    const { id } = req.params;
    const scorecard = await getScorecardById(id);
    if (!inScope(await assignedCandidateIds(req.user!), scorecard.candidateId)) {
      throw new AppError(
        404,
        'INTERVIEW_SCORECARD_NOT_FOUND',
        'Interview scorecard not found'
      );
    }
    sendSuccess(res, scorecard, 'Interview scorecard retrieved', 200);
  }
);

// GET /api/v1/ats/interview-scorecards/tag-suggestions
export const getTagSuggestions = catchAsync(
  async (_req: Request, res: Response) => {
    const suggestions = await fetchTagSuggestions();
    sendSuccess(res, suggestions, 'Tag suggestions retrieved', 200);
  }
);

// PATCH /api/v1/ats/interview-scorecards/:id
// Full re-save of editable fields; the service recomputes weighted scores.
export const updateInterviewScorecard = catchAsync(
  async (req: Request, res: Response) => {
    const { id } = req.params;
    const performedBy = req.user!._id;

    if (isInterviewerOnly(req)) {
      const existing = await getScorecardById(id);
      await assertCandidateVisible(req.user!, existing.candidateId, {
        code: 'INTERVIEW_SCORECARD_NOT_FOUND',
        message: 'Interview scorecard not found',
      });
      assertOneOf(
        String(performedBy),
        [existing.interviewerId, existing.createdBy],
        'You can only edit your own scorecards'
      );
    }

    const scorecard = await updateScorecard(id, req.body, performedBy);

    sendSuccess(res, scorecard, 'Interview scorecard updated', 200);
  }
);
