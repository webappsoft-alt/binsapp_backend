import crypto from "crypto";
import AdminSmsAlertSettings from "../../models/AdminSmsAlertSettings.js";
import SmsLog from "../../models/SmsLog.js";
import User from "../../models/User.js";
import logger from "../../config/logger.js";
import redis from "../../config/redis.js";
import { sendSMS } from "../../utils/sendSMS.js";
import { normalizePhone } from "../../utils/phone.js";
import { BadRequestError } from "../../utils/apiError.js";

/**
 * Admin SMS alerts: every new admin notification can also be texted to the
 * team's phones, so nobody has to keep the admin panel open.
 *
 * - One alert = one text per number, even when several admin accounts get the
 *   same notification (deduped for 2 minutes).
 * - Each category can be switched off (rental reminders are off by default —
 *   they repeat daily and would cost a lot of SMS).
 * - Safety cap: at most MAX_PER_HOUR alert texts per hour in total.
 * - Never throws into the caller: a text must not break the action that
 *   created the notification.
 */

export const ALERT_CATEGORIES = {
  orders: { label: "New orders & service requests", hint: "Dumpster, porta potty, junk & tree requests", default: true },
  signups: { label: "New sign-ups & applications", hint: "Customers, owners, companies, providers", default: true },
  leads: { label: "Leads & demo requests", hint: "Quote leads, commercial demo requests", default: true },
  support: { label: "Support tickets", hint: "New help requests", default: true },
  messages: { label: "Chat messages", hint: "New chat messages to admin", default: true },
  expo: { label: "Expo 2027", hint: "Registrations, booth & sponsor payments", default: true },
  reminders: { label: "Rental reminders", hint: "Overdue charges, rentals ending — repeats daily", default: false },
  other: { label: "Everything else", hint: "Any other admin alert", default: true },
};

const MAX_RECIPIENTS = 5;
const MAX_PER_HOUR = 60;
const DEDUPE_SECONDS = 120;
const MAX_LEN = 320;
const SETTINGS_TTL_MS = 30_000;
const ADMINS_TTL_MS = 60_000;

/** Which category an admin notification belongs to. */
export function categorize({ type = "", title = "", metadata } = {}) {
  const t = String(title || "").toLowerCase();
  const ty = String(type || "").toLowerCase();
  if (metadata?.source === "expo" || t.startsWith("expo ")) return "expo";
  if (/overdue|ending soon|rental end|reminder|expir/.test(t)) return "reminders";
  if (ty === "message" || /new message/.test(t)) return "messages";
  if (ty === "support" || /support|help request/.test(t)) return "support";
  if (ty === "lead_received" || /\blead\b|demo request|quote request/.test(t)) return "leads";
  if (ty === "user" || ty === "company" || /registered|application|sign[- ]?up/.test(t)) return "signups";
  if (ty === "order" || ty === "dustbin" || /request|order|booking/.test(t)) return "orders";
  return "other";
}

// ---------------------------------------------------------------- settings

let settingsCache = null;
let settingsAt = 0;

async function loadDoc() {
  return AdminSmsAlertSettings.findOneAndUpdate(
    { key: "default" },
    { $setOnInsert: { key: "default" } },
    { upsert: true, new: true, setDefaultsOnInsert: true },
  ).lean();
}

function shape(doc) {
  const categories = {};
  for (const [key, c] of Object.entries(ALERT_CATEGORIES)) {
    const v = doc?.categories?.[key];
    categories[key] = typeof v === "boolean" ? v : c.default;
  }
  return {
    enabled: doc?.enabled !== false,
    recipients: (doc?.recipients || []).map((r) => ({ phone: r.phone, country: r.country || "", label: r.label || "" })),
    categories,
  };
}

async function cachedSettings() {
  if (!settingsCache || Date.now() - settingsAt > SETTINGS_TTL_MS) {
    settingsCache = shape(await loadDoc());
    settingsAt = Date.now();
  }
  return settingsCache;
}

/** Admin page: settings + category list + whether this admin saw the intro. */
export async function getAdminSmsAlerts(adminId) {
  const doc = await loadDoc();
  const seen = (doc.introSeenBy || []).some((id) => String(id) === String(adminId));
  return {
    ...shape(doc),
    categoryList: Object.entries(ALERT_CATEGORIES).map(([key, c]) => ({ key, label: c.label, hint: c.hint, default: c.default })),
    maxRecipients: MAX_RECIPIENTS,
    introSeen: seen,
  };
}

export async function updateAdminSmsAlerts(adminId, { enabled, recipients, categories } = {}) {
  const set = {};
  if (typeof enabled === "boolean") set.enabled = enabled;
  if (Array.isArray(recipients)) {
    const clean = [];
    for (const r of recipients) {
      const raw = typeof r === "string" ? r : r?.phone;
      const phone = normalizePhone(raw);
      if (!phone) continue;
      if (!/^\+\d{8,15}$/.test(phone)) {
        throw new BadRequestError(`"${raw}" is not a valid phone number. Pick the country flag and type the full number.`);
      }
      if (clean.some((c) => c.phone === phone)) continue;
      clean.push({
        phone,
        country: String((typeof r === "object" && r?.country) || "").toLowerCase().slice(0, 2),
        label: String((typeof r === "object" && r?.label) || "").trim().slice(0, 40),
        addedAt: new Date(),
      });
    }
    if (clean.length > MAX_RECIPIENTS) throw new BadRequestError(`Up to ${MAX_RECIPIENTS} numbers.`);
    set.recipients = clean;
  }
  if (categories && typeof categories === "object") {
    for (const key of Object.keys(ALERT_CATEGORIES)) {
      if (typeof categories[key] === "boolean") set[`categories.${key}`] = categories[key];
    }
  }
  const update = { $set: set };
  // Saving the settings counts as having seen the intro.
  if (adminId) update.$addToSet = { introSeenBy: adminId };
  await AdminSmsAlertSettings.updateOne({ key: "default" }, update, { upsert: true });
  settingsCache = null;
  return getAdminSmsAlerts(adminId);
}

export async function markIntroSeen(adminId) {
  if (adminId) await AdminSmsAlertSettings.updateOne({ key: "default" }, { $addToSet: { introSeenBy: adminId } }, { upsert: true });
  return { introSeen: true };
}

// ---------------------------------------------------------------- sending

/**
 * North American 555-0100…555-0199 numbers are reserved for fiction: log them
 * as "mocked" without calling Twilio (lets us test without a real text).
 */
const isFictionalNumber = (e164) => /^\+1\d{3}55501\d{2}$/.test(e164);

async function deliver({ to, body, metadata }) {
  const phone = normalizePhone(to);
  if (!phone) return false;
  if (isFictionalNumber(phone)) {
    await SmsLog.create({ to: phone, body, type: "admin_alert", metadata, status: "mocked" }).catch(() => {});
    logger.info(`[ADMIN SMS MOCK] To: ${phone} | ${body}`);
    return true;
  }
  const res = await sendSMS({ to: phone, body, type: "admin_alert", metadata });
  if (!res?.success) logger.warn("admin_sms_alert.failed", { to: phone, error: res?.error || res?.message });
  return Boolean(res?.success);
}

const clip = (text) => {
  const t = String(text || "").replace(/\s+/g, " ").trim();
  return t.length > MAX_LEN ? `${t.slice(0, MAX_LEN - 1)}…` : t;
};

/** Redis SET NX with an in-memory fallback (if Redis is down). */
const memoryKeys = new Map();
async function claimOnce(key, seconds) {
  try {
    if (redis?.status === "ready") return (await redis.set(key, "1", "EX", seconds, "NX")) === "OK";
  } catch {
    /* fall back below */
  }
  const now = Date.now();
  for (const [k, exp] of memoryKeys) if (exp < now) memoryKeys.delete(k);
  if (memoryKeys.has(key)) return false;
  memoryKeys.set(key, now + seconds * 1000);
  return true;
}

async function underHourlyCap() {
  const key = `admin_sms_alert:hour:${new Date().toISOString().slice(0, 13)}`;
  try {
    if (redis?.status === "ready") {
      const n = await redis.incr(key);
      if (n === 1) await redis.expire(key, 3700);
      return n <= MAX_PER_HOUR;
    }
  } catch {
    /* fall through */
  }
  const since = new Date(Date.now() - 3600_000);
  return (await SmsLog.countDocuments({ type: "admin_alert", createdAt: { $gte: since } })) < MAX_PER_HOUR;
}

let adminIds = null;
let adminIdsAt = 0;
async function isAdminUser(id) {
  if (!id) return false;
  if (!adminIds || Date.now() - adminIdsAt > ADMINS_TTL_MS) {
    const admins = await User.find({ $or: [{ type: "admin" }, { role: "admin" }] }).select("_id").lean();
    adminIds = new Set(admins.map((a) => String(a._id)));
    adminIdsAt = Date.now();
  }
  return adminIds.has(String(id));
}

/**
 * Called for every saved notification. Texts it to the admin numbers when the
 * recipient is an admin and the category is switched on.
 */
export async function forwardAdminAlert({ to_id, type, title, description, metadata, notificationId } = {}) {
  try {
    if (!title && !description) return;
    if (metadata?.manual || metadata?.noSms) return;
    if (!(await isAdminUser(to_id))) return;
    const s = await cachedSettings();
    if (!s.enabled || !s.recipients.length) return;
    const category = categorize({ type, title, metadata });
    if (!s.categories[category]) return;

    const fingerprint = crypto.createHash("sha1").update(`${title}|${description}`).digest("hex");
    if (!(await claimOnce(`admin_sms_alert:${fingerprint}`, DEDUPE_SECONDS))) return;
    if (!(await underHourlyCap())) {
      logger.warn("admin_sms_alert.hourly_cap_reached", { title });
      return;
    }

    const body = clip(`BINS APP Admin · ${title}${description ? `: ${description}` : ""}`);
    const meta = { source: "admin_alert", category, refId: String(metadata?.refId || ""), notificationId: String(notificationId || "") };
    await Promise.all(s.recipients.map((r) => deliver({ to: r.phone, body, metadata: { ...meta, role: "admin", label: r.label } })));
  } catch (err) {
    logger.warn("admin_sms_alert.error", { message: err?.message });
  }
}

/** "Send test" button: one text to one of the saved numbers. */
export async function sendTestAlert(phone, adminId) {
  const s = shape(await loadDoc());
  const target = normalizePhone(phone);
  if (!s.recipients.some((r) => r.phone === target)) throw new BadRequestError("Save this number first, then send a test.");
  const ok = await deliver({
    to: target,
    body: "BINS APP Admin · Test: SMS alerts are on. You'll get a text like this for new orders, sign-ups, support tickets and expo activity.",
    metadata: { source: "admin_alert", category: "test", role: "admin", initiatedBy: String(adminId || "") },
  });
  if (!ok) throw new BadRequestError("The test SMS could not be sent. Check the number in SMS Logs.");
  return { sent: true };
}
