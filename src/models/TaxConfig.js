import mongoose from "mongoose";

const { Schema, model } = mongoose;

/**
 * Sales tax settings (one document, edited in admin → Tax settings).
 * Everything is OFF by default (client decision, Dec 12 2026): no tax is
 * charged until the tax review confirms the treatment per state and charge.
 *
 * states: { FL: { enabled, collector, charges: { rental, ... }, note } }
 *   collector "platform" = BINS APP collects (Stripe Tax; BINS must be
 *   registered in that state), "provider" = the provider is responsible
 *   (stored only; can't be switched on until provider payout of tax exists).
 */
const taxConfigSchema = new Schema(
  {
    key: { type: String, default: "default", unique: true },
    enabled: { type: Boolean, default: false },
    states: { type: Schema.Types.Mixed, default: () => ({}) },
    updatedBy: { type: Schema.Types.ObjectId, ref: "User", default: null },
  },
  { timestamps: true, minimize: false },
);

export default model("TaxConfig", taxConfigSchema);
