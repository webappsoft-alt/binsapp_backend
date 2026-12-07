import mongoose from "mongoose";

/**
 * Platform-wide "text me my admin alerts" settings (singleton, key "default").
 * Every new admin notification (orders, sign-ups, support, expo…) can also be
 * sent as an SMS to these numbers, so the team is told even when nobody has
 * the admin panel open. Each alert category can be switched on/off.
 */
const recipientSchema = new mongoose.Schema(
  {
    phone: { type: String, required: true, trim: true }, // E.164, e.g. +14075550123
    country: { type: String, default: "", trim: true, lowercase: true }, // iso2 for the flag, e.g. "us"
    label: { type: String, default: "", trim: true, maxlength: 40 }, // e.g. "Owner"
    addedAt: { type: Date, default: Date.now },
  },
  { _id: false },
);

const adminSmsAlertSettingsSchema = new mongoose.Schema(
  {
    key: { type: String, default: "default", unique: true },
    enabled: { type: Boolean, default: true },
    recipients: { type: [recipientSchema], default: [] },
    /** Category on/off. Missing key = the category default (see smsAlerts.js). */
    categories: { type: mongoose.Schema.Types.Mixed, default: {} },
    /** Admins who already saw (and closed) the "new feature" intro. */
    introSeenBy: { type: [mongoose.Schema.Types.ObjectId], default: [] },
  },
  { timestamps: true, minimize: false },
);

const AdminSmsAlertSettings =
  mongoose.models.AdminSmsAlertSettings || mongoose.model("AdminSmsAlertSettings", adminSmsAlertSettingsSchema);
export default AdminSmsAlertSettings;
