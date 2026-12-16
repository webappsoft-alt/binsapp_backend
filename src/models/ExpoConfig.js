import mongoose from "mongoose";

/** Singleton expo settings (admin-editable). */
const expoConfigSchema = new mongoose.Schema(
  {
    key: { type: String, default: "default", unique: true },
    /** early_bird now; switch to standard when the national campaign starts. */
    pricePhase: { type: String, enum: ["early_bird", "standard"], default: "early_bird" },
    /** Turn online checkout off without taking the page down. */
    checkoutEnabled: { type: Boolean, default: true },
    /** Keep large equipment sponsorship sales closed until the venue confirms capacity and placement. */
    equipmentSalesEnabled: { type: Boolean, default: false },
    /** PS1–PS6 stay listed but cannot be reserved until the Portable Sanitation Pavilion layout is confirmed with the venue (client, Dec 16 2026). */
    sanitationSalesEnabled: { type: Boolean, default: false },
    /**
     * Visitor registration (client: all admission is FREE, every registration
     * must be approved by admin, max 10 people per order incl. children).
     */
    registration: {
      open: { type: Boolean, default: true },
      maxPerOrder: { type: Number, default: 10, min: 1, max: 50 },
    },
    /**
     * Limited-time founding (early-bird) exhibitor pricing. Active while
     * enabled AND pricePhase is "early_bird" AND the deadline has not passed.
     * After endsAt the site + Stripe checkout switch to regular prices
     * automatically. endsAt null = no published deadline (no countdown).
     */
    earlyBird: {
      enabled: { type: Boolean, default: true },
      endsAt: { type: Date, default: null },
      headline: { type: String, default: "", trim: true, maxlength: 120 },
      subline: { type: String, default: "", trim: true, maxlength: 240 },
    },
    /**
     * Text visitors/exhibitors about their own registration or booking.
     * Team texts: platform-wide Admin SMS alerts.
     */
    sms: {
      visitorEnabled: { type: Boolean, default: true },
    },
    /** Admin-set quantities for adjustable sponsorships (null = no extra cap). */
    sponsorLimits: {
      gold: { type: Number, default: null, min: 0 },
      supporting: { type: Number, default: null, min: 0 },
    },
    /**
     * LEGACY (paid tickets were dropped — admission is free). Kept so old
     * documents still load. Visitor tickets. Prices come from the client — until then onSale is
     * false and visitors join the early-access list instead of paying.
     * onSale + price 0 = free registration with QR code.
     */
    tickets: {
      industry: {
        label: { type: String, default: "Industry Professional Pass" },
        onSale: { type: Boolean, default: false },
        price: { type: Number, default: null, min: 0 },
        maxPerOrder: { type: Number, default: 10 },
      },
      family: {
        label: { type: String, default: "Family & Entertainment Pass" },
        onSale: { type: Boolean, default: false },
        price: { type: Number, default: null, min: 0 },
        /** Child (under 12) price; null = same as adult price. */
        kidPrice: { type: Number, default: null, min: 0 },
        maxPerOrder: { type: Number, default: 10 },
      },
    },
  },
  { timestamps: true },
);

const ExpoConfig = mongoose.models.ExpoConfig || mongoose.model("ExpoConfig", expoConfigSchema);
export default ExpoConfig;
