import { Router } from 'express';
import { z } from 'zod';
import optionalAuthenticate from '../../shared/middleware/optionalAuthenticate';
import { publicApplyLimit } from '../../shared/middleware/publicRateLimit';
import authenticate from '../../shared/middleware/authenticate';
import {
  requireAppAccess,
  requirePermission,
  requireRoles,
} from '../../shared/middleware/authorize';
import { uploadAvatar, uploadResume } from '../../shared/middleware/upload';
import {
  httpUrlSchema,
  validate,
} from '../../shared/validators/common.validator';
import {
  approveCandidate,
  assignJob,
  changeJob,
  createCandidate,
  deleteCandidate,
  getAllCandidates,
  getCandidateTable,
  getCandidateTableIds,
  getCandidateById,
  getCandidateFile,
  publicParse,
  publicUploadAndParse,
  recheckCandidateAi,
  recheckCandidatesAi,
  markHiredIneligible,
  rejectCandidate,
  restoreCandidate,
  updateCandidate,
  updateEligibility,
  updateTalentPool,
  updateWorkEmail,
  uploadAvatar as uploadAvatarController,
} from './candidate.controller';

/** Most items accepted in a parsed-resume list (skills, experience...). */
const MAX_LIST = 100;

const createCandidateSchema = z.object({
  firstName: z.string().min(1).max(50),
  lastName: z.string().min(1).max(50),
  email: z.string().email(),
  phone: z.string().min(1),
  videoIntroUrl: httpUrlSchema.optional().nullable(),
  videoIntroSource: z.enum(['cloudinary', 'external']).optional().nullable(),
  yearsOfExperience: z.coerce.number().min(0).optional(),
  englishProficiency: z
    .enum(['basic', 'conversational', 'professional', 'fluent', 'native'])
    .optional()
    .nullable(),
  currentSalaryPHP: z.preprocess(
    v => (v === '' || v === undefined || v === null ? null : Number(v)),
    z.number().min(0).nullable()
  ),
  currentSalaryUSD: z.preprocess(
    v => (v === '' || v === undefined || v === null ? null : Number(v)),
    z.number().min(0).nullable()
  ),
  reasonForLeaving: z.string().max(500).optional().nullable(),
  cityOfResidence: z.string().max(100).optional().nullable(),
  parsedData: z.preprocess(
    v => {
      if (typeof v === 'string' && v.trim() !== '') {
        try {
          return JSON.parse(v);
        } catch {
          return null;
        }
      }
      return v ?? null;
    },
    z
      .object({
        summary: z.string().optional(),
        yearsOfExperience: z.number().min(0).optional(),
        skills: z.array(z.string()).max(MAX_LIST).optional(),
        languages: z.array(z.string()).max(MAX_LIST).optional(),
        certifications: z.array(z.string()).max(MAX_LIST).optional(),
        experience: z
          .array(
            z.object({
              company: z.string().optional(),
              title: z.string().optional(),
              duration: z.string().optional(),
              description: z.string().optional(),
            })
          )
          .max(MAX_LIST)
          .optional(),
        education: z
          .array(
            z.object({
              institution: z.string().optional(),
              degree: z.string().optional(),
              field: z.string().optional(),
              year: z.string().optional(),
            })
          )
          .max(MAX_LIST)
          .optional(),
      })
      .optional()
      .nullable()
  ),
  tags: z.array(z.string()).optional(),
  // Quick Import: assign this job in the same request, so a failed assign
  // never leaves a candidate without a job.
  jobId: z.string().min(1).optional(),
});

const updateCandidateSchema = z.object({
  firstName: z.string().trim().min(1).max(50).optional(),
  lastName: z.string().trim().min(1).max(50).optional(),
  phone: z.string().trim().min(1).optional(),
  videoIntroUrl: httpUrlSchema.optional().nullable(),
  videoIntroSource: z.enum(['cloudinary', 'external']).optional().nullable(),
  yearsOfExperience: z.number().min(0).optional(),
  tags: z.array(z.string()).optional(),
  parsedData: z
    .object({
      summary: z.string().optional(),
      yearsOfExperience: z.number().min(0).optional(),
      skills: z.array(z.string()).max(MAX_LIST).optional(),
      languages: z.array(z.string()).max(MAX_LIST).optional(),
      certifications: z.array(z.string()).max(MAX_LIST).optional(),
      experience: z
        .array(
          z.object({
            company: z.string().optional(),
            title: z.string().optional(),
            duration: z.string().optional(),
            description: z.string().optional(),
          })
        )
        .max(MAX_LIST)
        .optional(),
      education: z
        .array(
          z.object({
            institution: z.string().optional(),
            degree: z.string().optional(),
            field: z.string().optional(),
            year: z.string().optional(),
          })
        )
        .max(MAX_LIST)
        .optional(),
    })
    .optional()
    .nullable(),
  englishProficiency: z
    .enum(['basic', 'conversational', 'professional', 'fluent', 'native'])
    .optional()
    .nullable(),
  currentSalaryPHP: z.number().min(0).optional().nullable(),
  currentSalaryUSD: z.number().min(0).optional().nullable(),
  reasonForLeaving: z.string().max(500).optional().nullable(),
  cityOfResidence: z.string().max(100).optional().nullable(),
});

const talentPoolSchema = z.object({
  action: z.enum(['add', 'remove']),
  notes: z.string().optional(),
});

const rejectCandidateSchema = z
  .object({
    rejectionReasonId: z.string().min(1),
    destination: z
      .enum(['candidate_pool', 'permanently_ineligible'])
      .optional(),
    internalNotes: z.string().optional(),
  })
  .strict();

const assignJobSchema = z.object({
  jobId: z.string().optional(),
  startStageId: z.string().optional(),
});

const router = Router();

// ── PUBLIC ROUTES (no authentication required) ──

/**
 * @route   POST /api/v1/ats/candidates/public/parse
 * @desc    Parse resume and return structured JSON (NO Cloudinary upload, NO DB save)
 * @access  Public
 */
// Recruiters' Quick Import also uses this route, signed in, and is not limited.
router.post(
  '/public/parse',
  optionalAuthenticate,
  publicApplyLimit,
  uploadResume,
  publicParse
);

/**
 * @route   POST /api/v1/ats/candidates/public/upload-and-parse
 * @desc    Stateless — extract text, AI parse, and return
 *          { resumeOriginalName, resumeRawText, parsedData }.
 *          NO Cloudinary upload and NO candidate is created/saved here
 *          (the resume is uploaded and the candidate persisted only on final
 *          submit via POST /jobs/:id/apply).
 * @access  Public
 */
const publicApplySchema = z.object({
  firstName: z.string().min(1).max(50),
  lastName: z.string().min(1).max(50),
  email: z.string().email(),
  phone: z.string().min(1),
  videoIntroUrl: httpUrlSchema.optional().nullable(),
  videoIntroSource: z.enum(['cloudinary', 'external']).optional().nullable(),
  englishProficiency: z
    .enum(['basic', 'conversational', 'professional', 'fluent', 'native'])
    .optional()
    .nullable(),
  currentSalaryPHP: z.preprocess(
    v => (v === '' || v === undefined || v === null ? null : Number(v)),
    z.number().min(0).nullable()
  ),
  currentSalaryUSD: z.preprocess(
    v => (v === '' || v === undefined || v === null ? null : Number(v)),
    z.number().min(0).nullable()
  ),
  reasonForLeaving: z.string().max(500).optional().nullable(),
  cityOfResidence: z.string().max(100).optional().nullable(),
});

router.post(
  '/public/upload-and-parse',
  publicApplyLimit,
  uploadResume,
  validate(publicApplySchema, 'body'),
  publicUploadAndParse
);

// ── AUTHENTICATED ROUTES ──

router.use(authenticate);
router.use(requireAppAccess('ats'));

router.get('/', requirePermission('candidates', 'read'), getAllCandidates);
router.get(
  '/table',
  requirePermission('candidates', 'read'),
  getCandidateTable
);
router.get(
  '/table/ids',
  requirePermission('candidates', 'read'),
  getCandidateTableIds
);

router.post(
  '/',
  requirePermission('candidates', 'write'),
  uploadResume,
  validate(createCandidateSchema, 'body'),
  createCandidate
);

const objectId = z.string().regex(/^[a-f\d]{24}$/i, 'Invalid id');
const aiRecheckSchema = z.object({ ids: z.array(objectId).min(1).max(1000) });

router.post(
  '/ai-recheck',
  requirePermission('candidates', 'write'),
  validate(aiRecheckSchema, 'body'),
  recheckCandidatesAi
);

// Specific routes must be registered before /:id to avoid param capture
router.post(
  '/:id/approve',
  requirePermission('candidates', 'write'),
  validate(assignJobSchema),
  approveCandidate
);

router.post(
  '/:id/ai-recheck',
  requirePermission('candidates', 'write'),
  validate(z.object({ id: objectId }), 'params'),
  recheckCandidateAi
);

router.get('/:id', requirePermission('candidates', 'read'), getCandidateById);

// Resume / portfolio file, for signed-in users who can read the candidate.
router.get(
  '/:id/files/:kind',
  requirePermission('candidates', 'read'),
  validate(
    z.object({ id: objectId, kind: z.enum(['resume', 'portfolio']) }),
    'params'
  ),
  getCandidateFile
);

router.patch(
  '/:id',
  requirePermission('candidates', 'write'),
  validate(updateCandidateSchema),
  updateCandidate
);

router.delete(
  '/:id',
  requirePermission('candidates', 'manage'),
  deleteCandidate
);

router.post(
  '/:id/avatar',
  requirePermission('candidates', 'write'),
  uploadAvatar,
  uploadAvatarController
);

const workEmailSchema = z.object({
  // null (or empty) removes it.
  workEmail: z
    .union([z.string().trim().email(), z.literal(''), z.null()])
    .transform(v => (v ? v : null)),
});

router.patch(
  '/:id/work-email',
  requirePermission('candidates', 'write'),
  validate(z.object({ id: objectId }), 'params'),
  validate(workEmailSchema),
  updateWorkEmail
);

router.patch(
  '/:id/talent-pool',
  requirePermission('candidates', 'write'),
  validate(talentPoolSchema),
  updateTalentPool
);

router.patch(
  '/:id/reject',
  requirePermission('candidates', 'write'),
  validate(rejectCandidateSchema, 'body'),
  rejectCandidate
);

const eligibilitySchema = z.object({
  eligibilityStatus: z.enum(['eligible', 'permanently_ineligible']),
  reason: z.string().optional(),
});

const restoreCandidateSchema = z.object({
  jobId: z.string().min(1),
});

router.patch(
  '/:id/eligibility',
  requireRoles('admin'),
  validate(eligibilitySchema, 'body'),
  updateEligibility
);

const markHiredIneligibleSchema = z.object({
  rejectionReasonId: z.string().regex(/^[a-f\d]{24}$/i),
  internalNotes: z.string().max(2000).optional(),
});

router.patch(
  '/:id/mark-hired-ineligible',
  requireRoles('admin'),
  validate(markHiredIneligibleSchema, 'body'),
  markHiredIneligible
);

router.patch(
  '/:id/restore',
  requireRoles('admin'),
  validate(restoreCandidateSchema, 'body'),
  restoreCandidate
);

router.post(
  '/:id/assign-job',
  requirePermission('candidates', 'write'),
  validate(assignJobSchema),
  assignJob
);

const changeJobSchema = z.object({
  applicationId: z.string().min(1),
  targetJobId: z.string().min(1),
  startStageId: z.string().optional(),
});

router.post(
  '/:id/change-job',
  requirePermission('candidates', 'write'),
  validate(changeJobSchema, 'body'),
  changeJob
);

export default router;
