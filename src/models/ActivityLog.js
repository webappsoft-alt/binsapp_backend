import mongoose from "mongoose";

/**
 * One row per thing a user did in the system (login, order placed, profile
 * updated, admin approval…). Written by utils/activityLogger.js — never by
 * request bodies directly, so no secrets (OTP codes, tokens, card data) land here.
 */
const RETENTION_DAYS = Number(process.env.ACTIVITY_LOG_RETENTION_DAYS) || 180;

const activityLogSchema = new mongoose.Schema(
  {
    user: { type: mongoose.Schema.Types.ObjectId, ref: "User", index: true },
    actorName: { type: String, default: "" },
    actorEmail: { type: String, default: "" },
    actorPhone: { type: String, default: "" },
    /** User.role at the time (rentee | renter | admin | temp). */
    role: { type: String, default: "" },
    /** customer | provider | company | admin | guest — what the UI filters on. */
    roleLabel: { type: String, default: "customer", index: true },

    /** Stable key, e.g. "auth.login", "order.create", "profile.update". */
    action: { type: String, required: true, index: true },
    /** auth | order | profile | payment | chat | equipment | company | support | review | admin | other */
    category: { type: String, default: "other", index: true },
    description: { type: String, default: "" },
    success: { type: Boolean, default: true },

    /** web | mobile | socket | system */
    source: { type: String, default: "web" },
    method: { type: String, default: "" },
    path: { type: String, default: "" },
    statusCode: { type: Number, default: null },

    ip: { type: String, default: "" },
    location: { type: String, default: "" },
    device: { type: String, default: "" },
    userAgent: { type: String, default: "" },

    /** Small, whitelisted extra details (ids, counts) — never raw request bodies. */
    meta: { type: mongoose.Schema.Types.Mixed, default: undefined },
  },
  { timestamps: { createdAt: true, updatedAt: false }, versionKey: false },
);

activityLogSchema.index({ user: 1, createdAt: -1 });
activityLogSchema.index({ createdAt: -1 });
activityLogSchema.index({ category: 1, createdAt: -1 });
activityLogSchema.index({ createdAt: 1 }, { expireAfterSeconds: RETENTION_DAYS * 24 * 60 * 60, name: "activity_ttl" });

const ActivityLog = mongoose.models.ActivityLog || mongoose.model("ActivityLog", activityLogSchema);
export default ActivityLog;
