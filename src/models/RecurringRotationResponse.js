import mongoose from "mongoose";

const recurringRotationResponseSchema = new mongoose.Schema(
  {
    order: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Order",
      required: true,
      index: true,
    },
    provider: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
      index: true,
    },
    customer: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },
    loadNumber: { type: Number, required: true, min: 2 },
    scheduledAt: { type: Date, required: true },
    status: {
      type: String,
      enum: ["pending", "accepted", "rejected", "needs_attention", "completed"],
      default: "pending",
      index: true,
    },
    respondedAt: { type: Date, default: null },
    respondedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },
    remindersSent: {
      day: { type: Boolean, default: false },
      hour: { type: Boolean, default: false },
      halfHour: { type: Boolean, default: false },
    },
    attentionNotifiedAt: { type: Date, default: null },
  },
  { timestamps: true },
);

recurringRotationResponseSchema.index(
  { order: 1, loadNumber: 1 },
  { unique: true },
);

export default mongoose.model(
  "RecurringRotationResponse",
  recurringRotationResponseSchema,
);
