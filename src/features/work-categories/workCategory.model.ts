import { Document, Schema, model } from 'mongoose';

/** A kind of work a VA can pick when logging work in the CRM. */
export interface IWorkCategoryDocument extends Document {
  name: string;
  /** The name without case, so the same category cannot be added twice. */
  nameKey: string;
  /** Job roles that see it. Empty means every role. */
  roles: string[];
}

const workCategorySchema = new Schema<IWorkCategoryDocument>(
  {
    name: { type: String, required: true, trim: true },
    nameKey: { type: String, required: true, unique: true },
    roles: { type: [String], default: [] },
  },
  { timestamps: true }
);

export default model<IWorkCategoryDocument>('WorkCategory', workCategorySchema);
