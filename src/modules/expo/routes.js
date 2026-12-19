import express from "express";
import Joi from "joi";
import rateLimit from "express-rate-limit";
import { authenticate, admin } from "../../middlewares/auth.js";
import { validate } from "../../middlewares/validate.js";
import expoService from "./service.js";
import { SPONSOR_PACKAGES } from "./catalog.js";
import * as reg from "./registrations.js";
import { setSmsSettings } from "./sms.js";

const router = express.Router();

// Each checkout holds inventory for 30 min — stop one visitor holding everything.
const checkoutLimiter = rateLimit({ windowMs: 10 * 60 * 1000, max: 8, standardHeaders: true, legacyHeaders: false });

const registerLimiter = rateLimit({ windowMs: 10 * 60 * 1000, max: 10, standardHeaders: true, legacyHeaders: false });
// Cancelling a booking hold needs only its reference, so slow down guessing.
const cancelLimiter = rateLimit({ windowMs: 10 * 60 * 1000, max: 10, standardHeaders: true, legacyHeaders: false });
const trackLimiter = rateLimit({ windowMs: 60 * 1000, max: 60, standardHeaders: true, legacyHeaders: false });

const wrap = (fn) => async (req, res, next) => {
  try {
    res.json({ success: true, data: await fn(req) });
  } catch (err) {
    next(err);
  }
};

const text = (max) => Joi.string().trim().max(max).allow("");
/** Logos come from our own /upload-image endpoint (public GCS bucket, uploads/ folder). */
const uploadedLogo = Joi.string()
  .trim()
  .max(400)
  .pattern(/^https:\/\/storage\.googleapis\.com\/[a-z0-9._-]+\/uploads\/[\w.-]+$/i)
  .messages({ "string.pattern.base": "Please upload your company logo again." });
const checkoutSchema = Joi.object({
  kind: Joi.string().valid("booth", "sponsor").required(),
  boothId: Joi.string().trim().max(8).allow("", null),
  sponsorPackage: Joi.string().valid(...Object.keys(SPONSOR_PACKAGES)).allow("", null),
  companyName: Joi.string().trim().min(2).max(120).required(),
  contactName: Joi.string().trim().min(2).max(120).required(),
  email: Joi.string().trim().email().max(160).required(),
  phone: Joi.string().trim().min(7).max(30).required(),
  website: text(200),
  industry: text(60),
  notes: text(1000),
  logoUrl: uploadedLogo.required().messages({ "any.required": "Please upload your company logo.", "string.empty": "Please upload your company logo." }),
  showPublicly: Joi.boolean().default(false),
  agreeTerms: Joi.boolean().valid(true).required().messages({ "any.only": "Please accept the booking terms." }),
  source: text(60),
  utm: Joi.object().pattern(/^utm_[a-z]+$/, Joi.string().max(120)).default({}),
});

const utmSchema = Joi.object().pattern(/^utm_[a-z]+$/, Joi.string().max(120)).default({});
const registerSchema = Joi.object({
  path: Joi.string().valid("industry", "builder", "provider", "family").required(),
  name: Joi.string().trim().min(2).max(120).required(),
  email: Joi.string().trim().email().max(160).required(),
  phone: Joi.string().trim().max(30).allow(""),
  company: text(120),
  jobTitle: text(80),
  website: text(200),
  city: text(80),
  industry: text(60),
  interests: Joi.array().items(Joi.string().trim().max(60)).max(12).default([]),
  adults: Joi.number().integer().min(1).max(10).default(1),
  kids: Joi.number().integer().min(0).max(9).default(0),
  notes: text(1000),
  marketingOptIn: Joi.boolean().default(false),
  agreeTerms: Joi.boolean().valid(true).required().messages({ "any.only": "Please accept the event terms." }),
  source: text(60),
  referrer: text(300),
  utm: utmSchema,
});
const trackSchema = Joi.object({
  path: Joi.string().valid("landing", "exhibitor", "sponsor", "industry", "builder", "provider", "family").required(),
  step: Joi.string().valid("view", "start", "checkout").required(), // "complete" is counted by the server
  utm: utmSchema,
});
const adminBookingSchema = Joi.object({
  kind: Joi.string().valid("booth", "sponsor").required(),
  boothId: Joi.string().trim().max(8).allow("", null),
  sponsorPackage: Joi.string().valid(...Object.keys(SPONSOR_PACKAGES)).allow("", null),
  companyName: Joi.string().trim().min(2).max(120).required(),
  contactName: Joi.string().trim().min(2).max(120).required(),
  email: Joi.string().trim().email().max(160).required(),
  phone: text(30),
  website: text(200),
  industry: text(60),
  notes: text(1000),
  amount: Joi.number().min(0).max(1000000).allow(null),
  invoiceNumber: text(60),
  logoUrl: Joi.string().trim().uri({ scheme: ["https"] }).max(400).allow(""),
  showPublicly: Joi.boolean().default(false),
  adminNotes: text(2000),
});

// ---- public
router.get("/catalog", wrap(() => expoService.catalog()));
router.get("/inventory", wrap(() => expoService.inventory()));
router.post("/checkout", checkoutLimiter, validate(checkoutSchema), wrap((req) => expoService.startCheckout(req.body)));
router.get("/booking/:reference", wrap((req) => expoService.bookingStatus(req.params.reference, req.query.session_id)));
router.post("/booking/:reference/cancel", cancelLimiter, wrap((req) => expoService.cancelHold(req.params.reference)));

// free visitor registration (approval required) + QR passes
router.post("/register", registerLimiter, validate(registerSchema), wrap((req) => reg.register(req.body)));
router.get("/ticket/:token", wrap((req) => reg.ticketByToken(req.params.token)));
router.get("/ticket/:token/qr.png", async (req, res, next) => {
  try {
    const png = await reg.ticketQrPng(req.params.token);
    res.set("Content-Type", "image/png");
    res.set("Cache-Control", "private, max-age=86400");
    // Shown on the website (other origin) and in emails — helmet defaults to same-origin.
    res.set("Cross-Origin-Resource-Policy", "cross-origin");
    res.send(png);
  } catch (err) {
    next(err);
  }
});
router.post("/track", trackLimiter, validate(trackSchema), wrap((req) => reg.track(req.body)));

// ---- admin
router.get("/admin/registrations", authenticate, admin, wrap((req) => reg.adminRegistrations(req.query)));
router.patch(
  "/admin/registrations/:id",
  authenticate,
  admin,
  validate(
    Joi.object({
      approve: Joi.boolean(),
      decline: Joi.boolean(),
      declineReason: Joi.string().max(500).allow(""),
      checkIn: Joi.boolean(),
      cancel: Joi.boolean(),
      adminNotes: Joi.string().max(2000).allow(""),
      resendPass: Joi.boolean(),
    }),
  ),
  wrap((req) => reg.adminUpdateRegistration(req.params.id, req.body)),
);
router.post("/admin/check-in/:token", authenticate, admin, wrap((req) => reg.adminCheckInByToken(req.params.token)));
router.put(
  "/admin/registration-settings",
  authenticate,
  admin,
  validate(Joi.object({ open: Joi.boolean(), maxPerOrder: Joi.number().integer().min(1).max(50) })),
  wrap((req) => reg.adminSetRegistration(req.body)),
);
router.put(
  "/admin/sms-settings",
  authenticate,
  admin,
  validate(
    Joi.object({
      visitorEnabled: Joi.boolean(),
    }),
  ),
  wrap((req) => setSmsSettings(req.body)),
);
router.get("/admin/funnel", authenticate, admin, wrap((req) => reg.funnel(req.query)));
router.get("/admin/campaign-qr", authenticate, admin, async (req, res, next) => {
  try {
    const png = await reg.campaignQrPng(req.query.url);
    res.set("Content-Type", "image/png");
    res.set("Cache-Control", "private, max-age=300");
    res.send(png);
  } catch (err) {
    next(err);
  }
});
router.get("/admin/bookings", authenticate, admin, wrap((req) => expoService.adminList(req.query)));
router.post("/admin/bookings", authenticate, admin, validate(adminBookingSchema), wrap((req) => expoService.adminCreateBooking(req.body)));
router.patch(
  "/admin/bookings/:id",
  authenticate,
  admin,
  validate(
    Joi.object({
      publicApproved: Joi.boolean(),
      adminNotes: Joi.string().max(2000).allow(""),
      cancel: Joi.boolean(),
      markPaid: Joi.boolean(),
      invoiceNumber: Joi.string().max(60).allow(""),
      logoUrl: Joi.string().trim().uri({ scheme: ["https"] }).max(400).allow(""),
    }),
  ),
  wrap((req) => expoService.adminUpdate(req.params.id, req.body)),
);
router.put(
  "/admin/config",
  authenticate,
  admin,
  validate(
    Joi.object({
      pricePhase: Joi.string().valid("early_bird", "standard"),
      checkoutEnabled: Joi.boolean(),
      equipmentSalesEnabled: Joi.boolean(),
      sanitationSalesEnabled: Joi.boolean(),
      earlyBird: Joi.object({
        enabled: Joi.boolean(),
        endsAt: Joi.date().iso().allow(null),
        headline: Joi.string().trim().max(120).allow(""),
        subline: Joi.string().trim().max(240).allow(""),
      }),
      sponsorLimits: Joi.object({
        gold: Joi.number().integer().min(0).max(100).allow(null),
        supporting: Joi.number().integer().min(0).max(100).allow(null),
      }),
    }),
  ),
  wrap((req) => expoService.adminSetConfig(req.body)),
);

export default router;
