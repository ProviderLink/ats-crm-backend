import mongoose, { Document, Schema, model } from 'mongoose';

export const DAY_OFF_TYPES = ['holiday', 'leave', 'excused'] as const;
export type DayOffType = (typeof DAY_OFF_TYPES)[number];

/**
 * Days no EOD report is due: a holiday of some or all clients, or a VA's leave
 * or excused day. Days are company days (`YYYY-MM-DD`), both ends included.
 */
export interface IDayOffDocument extends Document {
  type: DayOffType;
  from: string;
  to: string;
  /** Holidays only. Empty means every client. */
  clientIds: mongoose.Types.ObjectId[];
  /** The VA, for leave and excused days. */
  candidateId: mongoose.Types.ObjectId | null;
  note: string;
}

const dayOffSchema = new Schema<IDayOffDocument>(
  {
    type: { type: String, enum: DAY_OFF_TYPES, required: true },
    from: { type: String, required: true },
    to: { type: String, required: true },
    clientIds: {
      type: [{ type: Schema.Types.ObjectId, ref: 'Client' }],
      default: [],
    },
    candidateId: { type: Schema.Types.ObjectId, ref: 'Candidate', default: null },
    note: { type: String, default: '', trim: true },
  },
  { timestamps: true }
);

dayOffSchema.index({ to: 1, from: 1 });

export default model<IDayOffDocument>('DayOff', dayOffSchema);
