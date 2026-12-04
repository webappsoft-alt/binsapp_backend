import mongoose from "mongoose";

/**
 * Expo visitor registration. All admission is FREE and must be approved by an
 * admin before the attendee gets a QR pass. Exhibitors and sponsors use
 * ExpoBooking.
 *
 * Categories (path):
 *   industry – Industry Professionals / Business Owners
 *   builder  – Builders / General Contractors / Developers
 *   provider – BINS APP Providers / Partners
 *   family   – General Public / Family
 *
 * pending    – submitted, waiting for admin review
 * approved   – admin approved → has a QR pass
 * declined   – admin declined
 * cancelled  – cancelled by admin
 * Legacy (from the earlier paid-ticket flow, kept so old records stay valid):
 * waitlist, hold, registered, paid, expired, failed
 */
const expoRegistrationSchema = new mongoose.Schema(
  {
    reference: { type: String, unique: true, index: true }, // EXPT-7F3K2Q
    path: { type: String, enum: ["industry", "builder", "provider", "family"], required: true, index: true },
    name: { type: String, required: true, trim: true },
    email: { type: String, required: true, trim: true, lowercase: true, index: true },
    phone: { type: String, default: "", trim: true },
    company: { type: String, default: "", trim: true },
    jobTitle: { type: String, default: "", trim: true }, // role / title
    website: { type: String, default: "", trim: true },
    city: { type: String, default: "", trim: true },
    industry: { type: String, default: "", trim: true },
    interests: { type: [String], default: [] },
    adults: { type: Number, default: 1 },
    kids: { type: Number, default: 0 }, // children 17 and under (free)
    quantity: { type: Number, default: 1 }, // total attendees (adults + kids)
    notes: { type: String, default: "", trim: true },

    ticketLabel: { type: String, default: "" },
    unitPrice: { type: Number, default: null }, // dollars
    amount: { type: Number, default: 0 }, // dollars actually charged (after promo)

    status: {
      type: String,
      enum: ["pending", "approved", "declined", "cancelled", "waitlist", "hold", "registered", "paid", "expired", "failed"],
      default: "pending",
      index: true,
    },
    holdExpiresAt: { type: Date, default: null },
    stripeSessionId: { type: String, default: null, index: true },
    stripePaymentIntentId: { type: String, default: null },
    promoCode: { type: String, default: "" },
    paidAt: { type: Date, default: null },

    /** Secret in the QR code / ticket link. Only set once a ticket is issued. */
    qrToken: { type: String }, // unset until issued (see unique index below)
    approvedAt: { type: Date, default: null },
    declinedAt: { type: Date, default: null },
    declineReason: { type: String, default: "", trim: true },
    checkedInAt: { type: Date, default: null },
    emailSentAt: { type: Date, default: null },
    emailSendStatus: { type: String, enum: ["sending", "sent", "failed"], default: null },
    emailSendingAt: { type: Date, default: null },
    marketingOptIn: { type: Boolean, default: false },
    tracking: {
      source: { type: String, default: "" },
      utm: { type: mongoose.Schema.Types.Mixed, default: {} },
      referrer: { type: String, default: "" },
    },
    adminNotes: { type: String, default: "" },
  },
  { timestamps: true },
);

expoRegistrationSchema.index(
  { qrToken: 1 },
  { unique: true, partialFilterExpression: { qrToken: { $type: "string" } }, name: "expo_reg_qr_unique" },
);

const ExpoRegistration =
  mongoose.models.ExpoRegistration || mongoose.model("ExpoRegistration", expoRegistrationSchema);
export default ExpoRegistration;
