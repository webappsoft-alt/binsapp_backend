import mongoose from "mongoose";

/**
 * Funnel counters for the expo landing page (/expo, views only) and the six registration paths, one document per
 * day + path + step + traffic source. Counts only — no personal data.
 */
const expoTrackEventSchema = new mongoose.Schema(
  {
    day: { type: String, required: true }, // YYYY-MM-DD (UTC)
    path: { type: String, enum: ["landing", "exhibitor", "sponsor", "industry", "builder", "provider", "family"], required: true },
    step: { type: String, enum: ["view", "start", "checkout", "complete"], required: true },
    source: { type: String, default: "direct" }, // utm_source or "direct"
    campaign: { type: String, default: "" }, // utm_campaign
    count: { type: Number, default: 0 },
  },
  { timestamps: true },
);

expoTrackEventSchema.index({ day: 1, path: 1, step: 1, source: 1, campaign: 1 }, { unique: true });

const ExpoTrackEvent = mongoose.models.ExpoTrackEvent || mongoose.model("ExpoTrackEvent", expoTrackEventSchema);
export default ExpoTrackEvent;
