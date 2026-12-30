import mongoose, { Document, Schema, model } from 'mongoose'
import type { IAssignment } from './assignment.types'

export interface IAssignmentDocument
  extends Omit<IAssignment, '_id' | 'candidateId' | 'clientId' | 'applicationId' | 'accountManagerId' | 'roleTypeId' | 'extraCategoryIds' | 'hiddenCategoryIds' | 'createdBy' | 'updatedBy'>,
    Document {
  candidateId: mongoose.Types.ObjectId
  clientId: mongoose.Types.ObjectId
  applicationId: mongoose.Types.ObjectId | null
  accountManagerId: mongoose.Types.ObjectId
  roleTypeId: mongoose.Types.ObjectId | null
  extraCategoryIds: mongoose.Types.ObjectId[]
  hiddenCategoryIds: mongoose.Types.ObjectId[]
  createdBy: mongoose.Types.ObjectId | null
  updatedBy: mongoose.Types.ObjectId | null
  toSafeObject(): IAssignment
}

const assignmentSchema = new Schema(
  {
    candidateId: { type: Schema.Types.ObjectId, ref: 'Candidate', required: true },
    clientId: { type: Schema.Types.ObjectId, ref: 'Client', required: true },
    // The ATS hire this came from; null on assignments made before it was kept.
    applicationId: { type: Schema.Types.ObjectId, ref: 'Application', default: null },
    status: {
      type: String,
      enum: ['active', 'on_hold', 'ended'],
      default: 'active',
    },
    serviceType: { type: String, required: true },
    // The type of VA: decides the work categories, with the ones added and
    // hidden for this assignment only.
    roleTypeId: { type: Schema.Types.ObjectId, ref: 'RoleType', default: null },
    extraCategoryIds: { type: [{ type: Schema.Types.ObjectId, ref: 'WorkCategory' }], default: [] },
    hiddenCategoryIds: { type: [{ type: Schema.Types.ObjectId, ref: 'WorkCategory' }], default: [] },
    // Contracted hours per week; scorecards measure hours against this.
    weeklyHours: { type: Number, default: 40, min: 1, max: 60 },
    startDate: { type: Date, required: true },
    endDate: { type: Date, default: null },
    accountManagerId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    notes: { type: String, default: null },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    updatedBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
  },
  { timestamps: true }
)

assignmentSchema.index({ candidateId: 1 })
assignmentSchema.index({ clientId: 1 })
assignmentSchema.index({ status: 1 })
assignmentSchema.index({ applicationId: 1 })
assignmentSchema.index({ candidateId: 1, clientId: 1 })
assignmentSchema.index({ accountManagerId: 1 })
assignmentSchema.index({ createdAt: -1 })

assignmentSchema.methods.toSafeObject = function (): IAssignment {
  const raw = this.toObject({ versionKey: false }) as Record<string, unknown>
  raw['_id'] = String(raw['_id'])
  raw['candidateId'] = String(raw['candidateId'])
  raw['clientId'] = String(raw['clientId'])
  raw['applicationId'] = raw['applicationId'] ? String(raw['applicationId']) : null
  raw['accountManagerId'] = String(raw['accountManagerId'])
  raw['roleTypeId'] = raw['roleTypeId'] ? String(raw['roleTypeId']) : null
  raw['extraCategoryIds'] = this.extraCategoryIds.map(String)
  raw['hiddenCategoryIds'] = this.hiddenCategoryIds.map(String)
  raw['createdBy'] = raw['createdBy'] ? String(raw['createdBy']) : null
  raw['updatedBy'] = raw['updatedBy'] ? String(raw['updatedBy']) : null
  return raw as unknown as IAssignment
}

export default model<IAssignmentDocument>('Assignment', assignmentSchema)
