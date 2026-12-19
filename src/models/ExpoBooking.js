import mongoose from "mongoose";

/**
 * One expo purchase: a booth, or a sponsorship (which may include a booth).
 *
 * Inventory safety: `inventoryKeys` lists everything this booking takes
 * ("booth:P12", "sponsor:title#1"). While `active` is true, a unique index
 * stops any other active booking from taking the same key — so two buyers can
 * never hold or buy the same booth / exclusive sponsorship at the same time.
 */
const ACTIVE_STATUSES = ["hold", "processing", "invoiced", "paid"];

const expoBookingSchema = new mongoose.Schema(
  {
    reference: { type: String, unique: true, index: true }, // EXPO-7F3K2Q
    kind: { type: String, enum: ["booth", "sponsor"], required: true },
    sponsorPackage: { type: String, default: null },
    boothId: { type: String, default: null },
    boothCategory: { type: String, default: null },
    label: { type: String, required: true }, // "Premium Booth P12"
    inventoryKeys: { type: [String], default: [] },
    active: { type: Boolean, default: true, index: true },

    pricePhase: { type: String, enum: ["early_bird", "standard"], required: true },
    amount: { type: Number, required: true }, // dollars
    currency: { type: String, default: "usd" },

    company: {
      name: { type: String, required: true, trim: true },
      contactName: { type: String, required: true, trim: true },
      email: { type: String, required: true, trim: true, lowercase: true },
      phone: { type: String, default: "", trim: true },
      website: { type: String, default: "", trim: true },
      industry: { type: String, default: "", trim: true },
      notes: { type: String, default: "", trim: true },
      /** Logo uploaded at checkout (or by admin) — shown on the floor plan once paid. */
      logoUrl: { type: String, default: "", trim: true },
    },
    /** Buyer agreed to show their logo + company name on the public floor plan. */
    showPublicly: { type: Boolean, default: false },
    /**
     * Admin "show on plan" switch. Client 2026-12-19: a paid spot must show the
     * buyer's logo right away, so new bookings start approved; admin can hide it.
     */
    publicApproved: { type: Boolean, default: true },

    /**
     * hold        – checkout started, booth reserved for a short time
     * processing  – paid by bank (ACH), waiting for the bank to confirm
     * invoiced    – reserved by admin for a negotiated deal / corporate invoice,
     *               waiting for payment (NOT secured until admin marks it paid)
     * paid        – Stripe confirmed payment → SECURED
     * expired     – checkout not finished in time, released
     * failed      – bank payment failed, released
     * cancelled   – cancelled by admin, released
     * needs_review– paid, but the item was taken meanwhile (refund/reassign)
     */
    status: {
      type: String,
      enum: ["hold", "processing", "invoiced", "paid", "expired", "failed", "cancelled", "needs_review"],
      default: "hold",
      index: true,
    },
    holdExpiresAt: { type: Date, default: null },
    stripeSessionId: { type: String, default: null, index: true },
    stripePaymentIntentId: { type: String, default: null },
    paymentMethodType: { type: String, default: null }, // card | us_bank_account | offline
    /** Created by an admin (negotiated deal / invoice) rather than online checkout. */
    createdByAdmin: { type: Boolean, default: false },
    invoiceNumber: { type: String, default: "", trim: true },
    paidAt: { type: Date, default: null },
    confirmationSentAt: { type: Date, default: null },
    adminNotes: { type: String, default: "" },
    tracking: {
      source: { type: String, default: "" },
      utm: { type: mongoose.Schema.Types.Mixed, default: {} },
    },
  },
  { timestamps: true },
);

expoBookingSchema.index(
  { inventoryKeys: 1 },
  { unique: true, partialFilterExpression: { active: true }, name: "expo_active_inventory_unique" },
);

expoBookingSchema.statics.ACTIVE_STATUSES = ACTIVE_STATUSES;

const ExpoBooking = mongoose.models.ExpoBooking || mongoose.model("ExpoBooking", expoBookingSchema);
export default ExpoBooking;
