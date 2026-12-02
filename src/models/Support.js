import mongoose from "mongoose";
const supportSchema = new mongoose.Schema({
  user: {
    type: mongoose.Schema.Types.ObjectId,
    ref: "User",
  },
  name: {
    type: String,
    required: true,
  },
  supportId: String,
  email: {
    type: String,
    required: true,
  },
  phone: {
    type: String,
    default: "",
  },
  msg: {
    type: String,
    required: true,
  },
  createdAt: {
    type: Date,
    default: Date.now,
    index: true,
  },
  updated_at: {
    type: Date,
    default: Date.now,
    index: true,
  },
  history: Array,
  // "account_security" tickets (e.g. "this sign-in wasn't me") are urgent for admins.
  category: {
    type: String,
    enum: ["general", "account", "account_security", "billing", "order"],
    default: "general",
    index: true,
  },
  priority: { type: String, enum: ["normal", "urgent"], default: "normal", index: true },
  // The reported sign-in: activity-log entry + what it showed (when, device, location, IP).
  securityReport: {
    activity: { type: mongoose.Schema.Types.ObjectId, ref: "ActivityLog" },
    kind: String,
    at: Date,
    ip: String,
    device: String,
    location: String,
    reporterIp: String,
    reporterDevice: String,
  },
  attended: {
    type: Boolean,
    default: false,
  },
  isAdminSeen: {
    type: Boolean,
    default: false,
  },
});

supportSchema.index(
  { "securityReport.activity": 1 },
  { unique: true, partialFilterExpression: { "securityReport.activity": { $exists: true } } },
);

export default mongoose.model("Support", supportSchema);
