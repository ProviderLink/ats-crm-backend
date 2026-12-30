import { Document, Schema, model } from 'mongoose';

/** A type of VA, such as "Virtual Medical Biller". Each assignment has one. */
export interface IRoleTypeDocument extends Document {
  name: string;
  /** The name without case, so the same type cannot be added twice. */
  nameKey: string;
}

const roleTypeSchema = new Schema<IRoleTypeDocument>(
  {
    name: { type: String, required: true, trim: true },
    nameKey: { type: String, required: true, unique: true },
  },
  { timestamps: true }
);

export default model<IRoleTypeDocument>('RoleType', roleTypeSchema);
