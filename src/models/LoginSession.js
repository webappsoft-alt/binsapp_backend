import mongoose from "mongoose";

/**
 * One row per successful login (one device / browser / app install).
 * The session id (`sid`) is put inside the user's JWTs, so a session can be
 * signed out on its own (admin "Sign out this device") without touching the others.
 */
const loginSessionSchema = new mongoose.Schema(
  {
    user: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true, index: true },
    sid: { type: String, required: true, unique: true },
    ip: { type: String, default: null },
    location: { type: String, default: null },
    coords: {
      lat: { type: Number, default: null },
      lng: { type: Number, default: null },
      source: { type: String, enum: ["ip", "profile", null], default: null },
    },
    device: { type: String, default: null }, // "Chrome on Windows", "BINS mobile app (iOS)"
    deviceType: { type: String, enum: ["desktop", "mobile", "tablet", "app", "unknown"], default: "unknown" },
    userAgent: { type: String, default: null },
    method: { type: String, default: "otp" },
    lastSeenAt: { type: Date, default: Date.now },
    revokedAt: { type: Date, default: null, index: true },
    revokedBy: { type: String, enum: ["admin", "user", "system", null], default: null },
    revokedReason: { type: String, default: null },
  },
  { timestamps: true },
);

loginSessionSchema.index({ user: 1, createdAt: -1 });

export default mongoose.models.LoginSession || mongoose.model("LoginSession", loginSessionSchema);
