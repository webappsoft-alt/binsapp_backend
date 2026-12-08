import crypto from "crypto";
import QRCode from "qrcode";
import ExpoRegistration from "../../models/ExpoRegistration.js";
import ExpoTrackEvent from "../../models/ExpoTrackEvent.js";
import ExpoConfig from "../../models/ExpoConfig.js";
import config from "../../config/env.js";
import logger from "../../config/logger.js";
import { sendAdminEmailToUser } from "../../utils/emailservice.js";
import { BadRequestError, NotFoundError } from "../../utils/apiError.js";
import { EXPO_EVENT_NAME } from "./catalog.js";
import { notifyExpoAdmins } from "./adminAlerts.js";
import { smsCustomer, smsSettings } from "./sms.js";

/**
 * Visitor registration. Admission is FREE for every approved registration —
 * there are no paid general-admission tickets. Flow:
 *   submit → "pending" (we email "received, under review")
 *   admin approves → "approved", QR pass issued and emailed
 *   admin declines → "declined", polite email
 * Up to 10 attendees per order (adults + children 17 and under).
 * The live concert is included with approved admission.
 */

export const REG_CATEGORIES = {
  industry: "Industry Professional / Business Owner",
  builder: "Builder / General Contractor / Developer",
  provider: "BINS APP Provider / Partner",
  family: "General Public / Family",
};
const REG_PATHS = Object.keys(REG_CATEGORIES);
/** "landing" = the /expo page itself (views only); the rest are funnels. */
const TRACK_PATHS = ["landing", "exhibitor", "sponsor", ...REG_PATHS];
const TRACK_STEPS = ["view", "start", "checkout", "complete"];
/** Statuses that hold a valid QR pass (approved + legacy issued tickets). */
const ISSUED = ["approved", "registered", "paid"];

const newReference = () => `EXPT-${crypto.randomBytes(4).toString("hex").toUpperCase().slice(0, 7)}`;
const newToken = () => crypto.randomBytes(18).toString("base64url");
const esc = (v) =>
  String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

const firstName = (name) => String(name || "").trim().split(/\s+/)[0] || "there";

function frontendBase() {
  return String(config.get("redirectFrontendUrl") || "https://binsapp.ai").replace(/\/+$/, "");
}

async function getConfig() {
  return ExpoConfig.findOneAndUpdate(
    { key: "default" },
    { $setOnInsert: { key: "default" } },
    { upsert: true, new: true, setDefaultsOnInsert: true },
  ).lean();
}

function regSettings(cfg) {
  return {
    open: cfg?.registration?.open !== false,
    maxPerOrder: Number(cfg?.registration?.maxPerOrder) || 10,
  };
}

/** What a visitor sees. */
export function publicRegistration(cfg) {
  const r = regSettings(cfg);
  return { free: true, approvalRequired: true, open: r.open, maxPerOrder: r.maxPerOrder, categories: REG_CATEGORIES };
}

// ---------------------------------------------------------------- tracking

/** Count one funnel step. Never throws — tracking must not break the page. */
export async function track({ path, step, utm = {} }) {
  if (!TRACK_PATHS.includes(path) || !TRACK_STEPS.includes(step)) return { ok: false };
  if (path === "landing" && step !== "view") return { ok: false };
  const day = new Date().toISOString().slice(0, 10);
  const source = String(utm.utm_source || "direct").toLowerCase().slice(0, 60);
  const campaign = String(utm.utm_campaign || "").toLowerCase().slice(0, 80);
  try {
    await ExpoTrackEvent.updateOne({ day, path, step, source, campaign }, { $inc: { count: 1 } }, { upsert: true });
  } catch (err) {
    // A parallel first insert can hit the unique index; retry the increment once.
    if (err?.code === 11000) {
      await ExpoTrackEvent.updateOne({ day, path, step, source, campaign }, { $inc: { count: 1 } }).catch(() => {});
    } else {
      logger.warn("expo.track_failed", { message: err.message });
    }
  }
  return { ok: true };
}

/**
 * Funnel per path (views → started → submitted → approved/paid) for the admin,
 * plus visits and results per traffic source and per campaign.
 * "landing" = views of the /expo page; "visits" below = landing + path page views.
 */
export async function funnel({ days = 30 } = {}) {
  const since = new Date(Date.now() - Math.max(1, Math.min(365, Number(days) || 30)) * 86400000).toISOString().slice(0, 10);
  const rows = await ExpoTrackEvent.aggregate([
    { $match: { day: { $gte: since } } },
    { $group: { _id: { path: "$path", step: "$step", source: "$source", campaign: "$campaign" }, n: { $sum: "$count" } } },
  ]);
  const paths = Object.fromEntries(TRACK_PATHS.map((p) => [p, { view: 0, start: 0, checkout: 0, complete: 0 }]));
  const blank = () => ({ landing: 0, views: 0, started: 0, submitted: 0, complete: 0 });
  const sources = {};
  const campaigns = {};
  for (const r of rows) {
    const { path, step } = r._id;
    if (!paths[path]) continue;
    paths[path][step] += r.n;
    const source = r._id.source || "direct";
    const campaign = r._id.campaign || "";
    const sk = source;
    const ck = `${source}|${campaign}`;
    sources[sk] ||= { source, ...blank() };
    campaigns[ck] ||= { source, campaign, ...blank() };
    for (const bucket of [sources[sk], campaigns[ck]]) {
      if (path === "landing") bucket.landing += r.n;
      else if (step === "view") bucket.views += r.n;
      else if (step === "start") bucket.started += r.n;
      else if (step === "checkout") bucket.submitted += r.n;
      else if (step === "complete") bucket.complete += r.n;
    }
  }
  const byReach = (a, b) => b.landing + b.views - (a.landing + a.views) || b.complete - a.complete;
  return {
    since,
    paths,
    sources: Object.values(sources).sort(byReach).slice(0, 20),
    campaigns: Object.values(campaigns).filter((c) => c.campaign).sort(byReach).slice(0, 30),
  };
}

// ---------------------------------------------------------------- registration

const who = (reg) =>
  `${reg.adults} adult${reg.adults === 1 ? "" : "s"}${reg.kids ? `, ${reg.kids} child${reg.kids === 1 ? "" : "ren"} (17 & under)` : ""}`;

function emailShell(inner) {
  return `<div style="font-family:Arial,sans-serif;max-width:560px">${inner}
    <p style="color:#64748b;font-size:12px;margin-top:24px">${esc(EXPO_EVENT_NAME)} · Dezerland Park, 5250 International Drive, Orlando, FL 32819</p></div>`;
}

async function sendReceivedEmail(reg) {
  const html = emailShell(`
    <h2 style="color:#0EBE3C">Registration received</h2>
    <p>Hi ${esc(reg.name)},</p>
    <p>Thanks for registering for the <strong>${esc(EXPO_EVENT_NAME)}</strong> as
    <strong>${esc(REG_CATEGORIES[reg.path])}</strong> (${esc(who(reg))}).</p>
    <p>Admission is <strong>free</strong> for approved registrations. Our team reviews every registration —
    once yours is approved we'll email your QR pass for check-in.</p>
    <p style="color:#64748b;font-size:13px">Reference: ${esc(reg.reference)}</p>`);
  await sendAdminEmailToUser(reg.email, `Registration received — ${reg.reference}`, true, html).catch((err) =>
    logger.warn("expo.reg_received_email_failed", { message: err?.message }),
  );
}

async function sendApprovedEmail(reg) {
  const startedAt = new Date();
  const staleBefore = new Date(startedAt.getTime() - 5 * 60 * 1000);
  const claimed = await ExpoRegistration.findOneAndUpdate(
    {
      _id: reg._id,
      status: { $in: ISSUED },
      $or: [{ emailSendingAt: null }, { emailSendingAt: { $lt: staleBefore } }],
    },
    { $set: { emailSendStatus: "sending", emailSendingAt: startedAt } },
  );
  if (!claimed) throw new BadRequestError("The QR pass email is already sending or this pass is no longer valid.");

  const ticketUrl = `${frontendBase()}/expo/ticket/${reg.qrToken}`;
  const qrCid = "expo-pass-qr";
  try {
    const qrImage = await QRCode.toBuffer(ticketUrl, { width: 440, margin: 1, errorCorrectionLevel: "M" });
    const html = emailShell(`
      <h2 style="color:#0EBE3C">You're approved — here's your expo pass</h2>
      <p>Hi ${esc(reg.name)}, your registration for the <strong>${esc(EXPO_EVENT_NAME)}</strong> is approved.</p>
      <p><strong>${esc(REG_CATEGORIES[reg.path])}</strong> · ${esc(who(reg))} · Free admission, live concert included</p>
      <p>Show this QR code at check-in:</p>
      <p><img src="cid:${qrCid}" alt="Expo pass QR code" width="220" height="220" style="border:1px solid #e2e8f0;border-radius:8px"/></p>
      <p><a href="${ticketUrl}" style="background:#0EBE3C;color:#fff;padding:10px 18px;border-radius:6px;text-decoration:none;font-weight:bold">Open my pass</a></p>
      <p style="color:#64748b;font-size:13px">Reference: ${esc(reg.reference)} · Keep this email — anyone with this QR code can check in with it.
      Dezerland attractions (go-karts, bowling, arcade, museum, etc.) are sold separately by the venue.</p>`);
    await sendAdminEmailToUser(
      reg.email,
      `Approved: your BINS APP Expo pass — ${reg.reference}`,
      true,
      html,
      [
        {
          filename: "expo-pass-qr.png",
          content: qrImage,
          contentType: "image/png",
          contentDisposition: "inline",
          cid: qrCid,
        },
      ],
      true,
    );
    const sentAt = new Date();
    await ExpoRegistration.updateOne(
      { _id: reg._id, emailSendingAt: startedAt },
      { $set: { emailSentAt: sentAt, emailSendStatus: "sent", emailSendingAt: null } },
    );
    reg.emailSentAt = sentAt;
    reg.emailSendStatus = "sent";
    reg.emailSendingAt = null;
  } catch (err) {
    await ExpoRegistration.updateOne(
      { _id: reg._id, emailSendingAt: startedAt },
      { $set: { emailSendStatus: "failed", emailSendingAt: null } },
    );
    logger.warn("expo.reg_approved_email_failed", { message: err?.message });
    throw err;
  }
}

async function sendDeclinedEmail(reg) {
  const html = emailShell(`
    <h2 style="color:#0f172a">About your expo registration</h2>
    <p>Hi ${esc(reg.name)},</p>
    <p>Thank you for your interest in the <strong>${esc(EXPO_EVENT_NAME)}</strong>. We're unable to approve this registration.</p>
    ${reg.declineReason ? `<p>${esc(reg.declineReason)}</p>` : ""}
    <p>If you think this is a mistake, just reply to this email.</p>
    <p style="color:#64748b;font-size:13px">Reference: ${esc(reg.reference)}</p>`);
  await sendAdminEmailToUser(reg.email, `Your BINS APP Expo registration — ${reg.reference}`, true, html).catch((err) =>
    logger.warn("expo.reg_declined_email_failed", { message: err?.message }),
  );
}

/** Submit a free registration. It waits for admin approval. */
export async function register(input) {
  const cfg = await getConfig();
  const s = regSettings(cfg);
  if (!s.open) throw new BadRequestError("Registration is closed right now. Please contact us.");
  const path = input.path;
  if (!REG_PATHS.includes(path)) throw new BadRequestError("Choose a registration type.");

  const adults = Math.max(1, Number(input.adults) || 1);
  const kids = Math.max(0, Number(input.kids) || 0);
  const people = adults + kids;
  if (people > s.maxPerOrder) {
    throw new BadRequestError(`Up to ${s.maxPerOrder} attendees per registration (adults + children). Contact us for larger groups.`);
  }

  // One open registration per email (a group uses adults/kids on one registration).
  const emailNorm = String(input.email || "").trim().toLowerCase();
  if (emailNorm) {
    const escapedEmail = emailNorm.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const existing = await ExpoRegistration.exists({
      email: { $regex: `^${escapedEmail}$`, $options: "i" },
      status: { $in: ["pending", "waitlist", ...ISSUED] },
    });
    if (existing) {
      throw new BadRequestError(
        "This email is already registered. Check your inbox for your confirmation, or contact us to change your registration.",
      );
    }
  }

  const reg = await ExpoRegistration.create({
    reference: newReference(),
    path,
    name: input.name,
    email: input.email,
    phone: input.phone || "",
    company: input.company || "",
    jobTitle: input.jobTitle || "",
    website: input.website || "",
    city: input.city || "",
    industry: input.industry || "",
    interests: input.interests || [],
    adults,
    kids,
    quantity: people,
    notes: input.notes || "",
    ticketLabel: REG_CATEGORIES[path],
    unitPrice: 0,
    amount: 0,
    status: "pending",
    marketingOptIn: Boolean(input.marketingOptIn),
    tracking: { source: input.source || `register_${path}`, utm: input.utm || {}, referrer: input.referrer || "" },
  });
  track({ path, step: "checkout", utm: reg.tracking?.utm || {} }); // "submitted"
  // Don't make the visitor wait on the mail server.
  sendReceivedEmail(reg).catch((err) =>
    logger.warn("expo.reg_received_email_background_failed", { message: err?.message }),
  );
  smsCustomer({
    phone: reg.phone,
    kind: "expo_registration_received",
    refId: reg.reference,
    body: `BINS APP Expo 2027: Hi ${firstName(reg.name)}, we received your free registration ${reg.reference} for ${people} ${people === 1 ? "person" : "people"}. We'll text and email your QR pass once it's approved.`,
  });
  notifyExpoAdmins({
    kind: "expo_registration",
    path: "/expo-registrations",
    refId: reg.reference,
    title: "Expo registration waiting for approval",
    description: `${reg.name}${reg.company ? ` (${reg.company})` : ""} · ${REG_CATEGORIES[path]} · ${people} attendee${people === 1 ? "" : "s"}${kids ? ` incl. ${kids} kid${kids === 1 ? "" : "s"}` : ""} · ${reg.reference}`,
  });
  return { reference: reg.reference, status: "pending", category: REG_CATEGORIES[path], attendees: people };
}

/** Public pass page (token = the secret in the QR code). */
export async function ticketByToken(token) {
  const reg = await ExpoRegistration.findOne({ qrToken: String(token || "") }).lean();
  if (!reg || ![...ISSUED, "cancelled"].includes(reg.status)) throw new NotFoundError("Pass not found.");
  return {
    reference: reg.reference,
    valid: ISSUED.includes(reg.status),
    path: reg.path,
    label: REG_CATEGORIES[reg.path] || reg.ticketLabel,
    name: reg.name,
    company: reg.company,
    adults: reg.adults,
    kids: reg.kids,
    quantity: reg.quantity,
    checkedInAt: reg.checkedInAt,
    event: EXPO_EVENT_NAME,
  };
}

/**
 * Admin campaign tool: QR code (PNG) for a trackable expo link. Only links to
 * our own website are encoded, so this can't be used as a QR generator for
 * arbitrary URLs.
 */
export async function campaignQrPng(url) {
  let u;
  try {
    u = new URL(String(url || ""));
  } catch {
    throw new BadRequestError("Invalid link.");
  }
  const allowed = new Set(["binsapp.ai", "www.binsapp.ai", new URL(frontendBase()).hostname]);
  if (!allowed.has(u.hostname) || !u.pathname.startsWith("/expo")) throw new BadRequestError("Only BINS APP expo links can be turned into a QR code.");
  return QRCode.toBuffer(u.toString(), { width: 720, margin: 2, errorCorrectionLevel: "M" });
}

export async function ticketQrPng(token) {
  const reg = await ExpoRegistration.findOne({ qrToken: String(token || ""), status: { $in: ISSUED } }, { qrToken: 1 }).lean();
  if (!reg) throw new NotFoundError("Pass not found.");
  return QRCode.toBuffer(`${frontendBase()}/expo/ticket/${reg.qrToken}`, { width: 440, margin: 1, errorCorrectionLevel: "M" });
}

// ---------------------------------------------------------------- admin

export async function adminRegistrations({ path = "all", status = "all", search = "", page = 1, limit = 25 } = {}) {
  const q = {};
  if (path !== "all") q.path = path;
  if (status === "approved") q.status = { $in: ISSUED };
  else if (status !== "all") q.status = status;
  const term = String(search || "").trim();
  if (term) {
    const rx = new RegExp(term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
    q.$or = [{ reference: rx }, { name: rx }, { email: rx }, { company: rx }, { phone: rx }, { industry: rx }];
  }
  const p = Math.max(1, Number(page) || 1);
  const l = Math.min(100, Math.max(1, Number(limit) || 25));
  const issued = { status: { $in: ISSUED } };
  const [items, total, byPath, people, checkedIn, cfg] = await Promise.all([
    ExpoRegistration.find(q).sort({ createdAt: -1 }).skip((p - 1) * l).limit(l).select("-qrToken").lean(),
    ExpoRegistration.countDocuments(q),
    ExpoRegistration.aggregate([{ $group: { _id: { path: "$path", status: "$status" }, n: { $sum: 1 }, people: { $sum: "$quantity" } } }]),
    ExpoRegistration.aggregate([{ $match: issued }, { $group: { _id: null, n: { $sum: "$quantity" }, kids: { $sum: "$kids" } } }]),
    ExpoRegistration.countDocuments({ ...issued, checkedInAt: { $ne: null } }),
    getConfig(),
  ]);
  const counts = {};
  for (const r of byPath) {
    const st = ISSUED.includes(r._id.status) ? "approved" : r._id.status;
    counts[r._id.path] ||= {};
    counts[r._id.path][st] = (counts[r._id.path][st] || 0) + r.n;
  }
  return {
    items,
    total,
    page: p,
    limit: l,
    counts,
    categories: REG_CATEGORIES,
    pending: Object.values(counts).reduce((n, c) => n + (c.pending || 0), 0),
    attendeesApproved: people[0]?.n || 0,
    kidsApproved: people[0]?.kids || 0,
    checkedIn,
    settings: regSettings(cfg),
    sms: smsSettings(cfg),
  };
}

export async function adminUpdateRegistration(id, { approve, decline, declineReason, checkIn, cancel, adminNotes, resendPass } = {}) {
  const reg = await ExpoRegistration.findById(id);
  if (!reg) throw new NotFoundError("Registration not found.");
  if (typeof adminNotes === "string") reg.adminNotes = adminNotes;

  if (approve) {
    if (!["pending", "declined", "waitlist"].includes(reg.status)) throw new BadRequestError("This registration is already decided.");
    if (!reg.qrToken) reg.qrToken = newToken();
    reg.status = "approved";
    reg.approvedAt = new Date();
    reg.declinedAt = null;
    reg.emailSentAt = null;
    reg.emailSendStatus = null;
    reg.emailSendingAt = null;
    await reg.save();
    track({ path: reg.path, step: "complete", utm: reg.tracking?.utm || {} });
    // Text first: a mail-server hiccup must not stop the visitor getting their pass link.
    smsCustomer({
      phone: reg.phone,
      kind: "expo_registration_approved",
      refId: reg.reference,
      body: `BINS APP Expo 2027: You're approved! ${reg.quantity} ${reg.quantity === 1 ? "person" : "people"} · Sat, Mar 6, 2027 · Dezerland Park Orlando. Your QR pass: ${frontendBase()}/expo/ticket/${reg.qrToken} (also emailed). Concert included.`,
    });
    // Email in the background: the admin gets an answer right away, and the
    // send status (sending / sent / failed) is stored on the registration.
    sendApprovedEmail(reg).catch((err) =>
      logger.warn("expo.reg_approved_email_background_failed", { message: err?.message }),
    );
  } else if (resendPass) {
    if (!ISSUED.includes(reg.status)) throw new BadRequestError("Only approved registrations can receive a QR pass.");
    if (!reg.qrToken) reg.qrToken = newToken();
    await sendApprovedEmail(reg);
  } else if (decline) {
    if (!["pending", "waitlist"].includes(reg.status)) throw new BadRequestError("Only pending registrations can be declined. Use cancel for approved passes.");
    reg.status = "declined";
    reg.declinedAt = new Date();
    reg.declineReason = String(declineReason || "").trim();
    await reg.save();
    await sendDeclinedEmail(reg);
    smsCustomer({
      phone: reg.phone,
      kind: "expo_registration_declined",
      refId: reg.reference,
      body: `BINS APP Expo 2027: Sorry, we couldn't approve registration ${reg.reference}. We've sent details by email — just reply there with any questions.`,
    });
  }

  if (typeof checkIn === "boolean") {
    if (checkIn && !ISSUED.includes(reg.status)) throw new BadRequestError("Only approved registrations can be checked in.");
    reg.checkedInAt = checkIn ? new Date() : null;
  }
  if (cancel) reg.status = "cancelled";
  await reg.save();
  const out = reg.toObject();
  delete out.qrToken;
  return out;
}

/** Admin: open/close registration and the per-order attendee cap. */
export async function adminSetRegistration({ open, maxPerOrder } = {}) {
  const set = {};
  if (typeof open === "boolean") set["registration.open"] = open;
  if (maxPerOrder != null) set["registration.maxPerOrder"] = maxPerOrder;
  if (Object.keys(set).length) await ExpoConfig.updateOne({ key: "default" }, { $set: set }, { upsert: true });
  return regSettings(await getConfig());
}

/** Admin check-in from a scanned QR link. */
export async function adminCheckInByToken(token) {
  const reg = await ExpoRegistration.findOne({ qrToken: String(token || "") });
  if (!reg) throw new NotFoundError("Pass not found.");
  if (!ISSUED.includes(reg.status)) throw new BadRequestError("This pass is not valid.");
  const already = reg.checkedInAt;
  if (!already) {
    reg.checkedInAt = new Date();
    await reg.save();
  }
  return {
    reference: reg.reference,
    name: reg.name,
    category: REG_CATEGORIES[reg.path] || reg.path,
    adults: reg.adults,
    kids: reg.kids,
    quantity: reg.quantity,
    alreadyCheckedIn: Boolean(already),
    checkedInAt: reg.checkedInAt,
  };
}
