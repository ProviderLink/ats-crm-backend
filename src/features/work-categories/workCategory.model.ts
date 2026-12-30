import mongoose, { Document, Schema, model } from 'mongoose';

/**
 * Who sees a category: every VA, the VAs of some role types, or only the
 * assignments it is added to.
 */
export const CATEGORY_SCOPES = ['all', 'roles', 'assignments'] as const;
export type CategoryScope = (typeof CATEGORY_SCOPES)[number];

/** A kind of work a VA can pick when logging work in the CRM. */
export interface IWorkCategoryDocument extends Document {
  name: string;
  /** The name without case, so the same category cannot be added twice. */
  nameKey: string;
  scope: CategoryScope;
  /** The role types that see it, for the scope `roles`. */
  roleTypeIds: mongoose.Types.ObjectId[];
}

const workCategorySchema = new Schema<IWorkCategoryDocument>(
  {
    name: { type: String, required: true, trim: true },
    nameKey: { type: String, required: true, unique: true },
    scope: { type: String, enum: CATEGORY_SCOPES, default: 'all' },
    roleTypeIds: {
      type: [{ type: Schema.Types.ObjectId, ref: 'RoleType' }],
      default: [],
    },
  },
  { timestamps: true }
);

export default model<IWorkCategoryDocument>('WorkCategory', workCategorySchema);
