import { Schema, model } from "mongoose";

// Singleton: site-wide promo surfaces controlled from the admin "Ads" page.
const topBarSchema = new Schema(
  {
    enabled: { type: Boolean, default: true },
    badge: { type: String, default: "EXPO 2027", trim: true },
    text: {
      type: String,
      default: "North America's dumpster & waste industry expo — March 6, 2027. Booths now open.",
      trim: true,
    },
    linkLabel: { type: String, default: "Reserve space", trim: true },
    linkUrl: { type: String, default: "/expo", trim: true },
    theme: { type: String, enum: ["lime", "dark", "brand"], default: "lime" },
  },
  { _id: false },
);

const modalSchema = new Schema(
  {
    enabled: { type: Boolean, default: false },
    eyebrow: { type: String, default: "Expo 2027", trim: true },
    title: { type: String, default: "Book your booth at Expo 2027", trim: true },
    body: {
      type: String,
      default:
        "Meet haulers, dumpster owners and manufacturers in one hall. Exclusive VIP pre-national-launch pricing for founding exhibitors and sponsors.",
      trim: true,
    },
    imageUrl: { type: String, default: "", trim: true },
    ctaLabel: { type: String, default: "View floor plan", trim: true },
    ctaUrl: { type: String, default: "/expo#floor-plan", trim: true },
    delaySeconds: { type: Number, default: 2, min: 0, max: 60 },
    hideOnPaths: { type: [String], default: ["/expo"] },
  },
  { _id: false },
);

const siteAdsSchema = new Schema(
  {
    topBar: { type: topBarSchema, default: () => ({}) },
    modal: { type: modalSchema, default: () => ({}) },
  },
  { timestamps: true },
);

export default model("SiteAds", siteAdsSchema);
