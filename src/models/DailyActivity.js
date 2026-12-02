import mongoose from "mongoose";

/**
 * One row per user per day they used the system (any authenticated request or
 * socket connection). Counting rows for a day gives that day's active users.
 */
const dailyActivitySchema = new mongoose.Schema(
  {
    /** YYYY-MM-DD in ACTIVITY_TIMEZONE (default UTC). */
    day: { type: String, required: true },
    user: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    roleLabel: { type: String, default: "customer" },
    firstSeen: { type: Date, default: Date.now },
    lastSeen: { type: Date, default: Date.now },
    lastIp: { type: String, default: "" },
    lastDevice: { type: String, default: "" },
    hits: { type: Number, default: 0 },
  },
  { versionKey: false },
);

dailyActivitySchema.index({ day: 1, user: 1 }, { unique: true });
dailyActivitySchema.index({ day: 1, roleLabel: 1 });
dailyActivitySchema.index({ day: 1, lastSeen: -1 });

const DailyActivity = mongoose.models.DailyActivity || mongoose.model("DailyActivity", dailyActivitySchema);
export default DailyActivity;
