import { Schema, model } from "mongoose";

// Singleton: temporary overage authorization hold amounts (admin-editable).
// A hold is NOT a fee — it is a temporary card authorization placed when a
// provider accepts a dumpster order, used only to collect a documented
// tonnage overage at completion. Unused amounts are released.
export const HOLD_SIZE_KEYS = ["6-8", "10-12", "14-16", "18-20", "30", "40"];

export const DEFAULT_HOLD_AMOUNTS = {
  "6-8": 250,
  "10-12": 250,
  "14-16": 250,
  "18-20": 300,
  30: 400,
  40: 500,
};

const overageHoldConfigSchema = new Schema(
  {
    key: { type: String, default: "default", unique: true },
    enabled: { type: Boolean, default: true },
    // { "6-8": 250, "10-12": 250, ... } — Mixed because size keys like "30"
    // would be read as array positions by Mongoose path casting.
    amounts: { type: Schema.Types.Mixed, default: () => ({ ...DEFAULT_HOLD_AMOUNTS }) },
    // Concrete / dirt / heavy debris orders use this amount regardless of size.
    heavyAmount: { type: Number, min: 0, default: 750 },
    // Used when the dumpster size cannot be determined.
    defaultAmount: { type: Number, min: 0, default: 250 },
    // Card authorizations expire after ~7 days; renew holds older than this.
    reauthAfterDays: { type: Number, min: 1, max: 6, default: 6 },
  },
  { timestamps: true },
);

export default model("OverageHoldConfig", overageHoldConfigSchema);
