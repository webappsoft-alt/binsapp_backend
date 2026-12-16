import axios from "axios";
import User from "../models/User.js";
import config from "../config/env.js";
import { logger } from "../config/logger.js";
import { ApiError } from "./apiError.js";
import { sendEmail } from "./emailHelper.js";
import { sendSMS } from "./sendSMS.js";
import { phoneLookupVariants } from "./phone.js";
import { logActivity } from "./activityLogger.js";
import { secureAccountUrl, SECURITY_REPORT_TTL_DAYS } from "./securityReport.js";

/**
 * Login brute-force protection + login alerts.
 *
 * Login is phone + OTP, so a "wrong attempt" is a wrong OTP code on /auth/verify-otp.
 * After MAX_FAILED_LOGIN_ATTEMPTS wrong codes the account is locked for
 * LOGIN_LOCK_MINUTES: send-otp and verify-otp are both refused until it expires.
 * State lives on the user document (`lastLogin`, `loginSecurity`), so it applies to
 * every client — web and the mobile apps hit the same endpoints.
 */
export const MAX_FAILED_LOGIN_ATTEMPTS = 3;
export const LOGIN_LOCK_MINUTES = 5;
/** Failed attempts older than this no longer count towards a lock. */
const FAILED_ATTEMPT_WINDOW_MINUTES = 15;
const RECENT_LOGIN_HISTORY = 10;

export class LoginLockedError extends ApiError {
  constructor(retryAfterSec, lockedUntil) {
    const minutes = Math.max(1, Math.ceil(retryAfterSec / 60));
    super(
      "LOGIN_LOCKED",
      429,
      `Too many wrong attempts. Please try again in ${minutes} minute${minutes === 1 ? "" : "s"}.`,
    );
    this.retryAfterSec = retryAfterSec;
    this.lockedUntil = lockedUntil;
  }

  format(res) {
    res.set("Retry-After", String(this.retryAfterSec));
    return res.status(429).json({
      success: false,
      code: this.code,
      message: this.message,
      error: this.message,
      msg: this.message,
      status: 429,
      locked: true,
      retryAfterSec: this.retryAfterSec,
      lockedUntil: this.lockedUntil,
      timestamp: new Date().toISOString(),
    });
  }
}

// ---------------------------------------------------------------------------
// Request context: IP, location, device
// ---------------------------------------------------------------------------

let geoipLookup;
async function lookupGeo(ip) {
  if (geoipLookup === undefined) {
    try {
      const mod = await import("geoip-lite");
      geoipLookup = (mod.default || mod).lookup;
    } catch {
      geoipLookup = null; // optional dependency not installed
    }
  }
  if (!geoipLookup || !ip) return null;
  try {
    return geoipLookup(ip);
  } catch {
    return null;
  }
}

function clientIp(req) {
  const cf = req.headers["cf-connecting-ip"];
  if (typeof cf === "string" && cf) return cf.trim();
  const forwarded = req.headers["x-forwarded-for"];
  if (typeof forwarded === "string" && forwarded) {
    return forwarded.split(",")[0].trim();
  }
  return (req.ip || req.socket?.remoteAddress || "").replace(/^::ffff:/, "");
}

function isPrivateIp(ip) {
  return (
    !ip ||
    ip === "::1" ||
    ip.startsWith("127.") ||
    ip.startsWith("10.") ||
    ip.startsWith("192.168.") ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(ip) ||
    ip.startsWith("fc") ||
    ip.startsWith("fd")
  );
}

function describeDevice(userAgent = "", platformHeader = "") {
  const ua = String(userAgent);
  const platform = String(platformHeader || "").toLowerCase();
  if (platform === "ios" || platform === "android") {
    return `BINS mobile app (${platform === "ios" ? "iOS" : "Android"})`;
  }
  // Native app HTTP stacks
  if (/okhttp|Dart\/|CFNetwork|Expo|ReactNative/i.test(ua)) {
    const os = /CFNetwork|Darwin|iPhone|iPad/i.test(ua) ? "iOS" : "Android";
    return `BINS mobile app (${os})`;
  }
  const os = /iPhone|iPad/i.test(ua)
    ? "iOS"
    : /Android/i.test(ua)
      ? "Android"
      : /Windows/i.test(ua)
        ? "Windows"
        : /Mac OS X|Macintosh/i.test(ua)
          ? "macOS"
          : /Linux/i.test(ua)
            ? "Linux"
            : null;
  const browser = /Edg\//.test(ua)
    ? "Edge"
    : /OPR\//.test(ua)
      ? "Opera"
      : /Chrome\//.test(ua)
        ? "Chrome"
        : /Firefox\//.test(ua)
          ? "Firefox"
          : /Safari\//.test(ua)
            ? "Safari"
            : null;
  const isMobile = /Mobile|iPhone|Android/i.test(ua);
  if (!os && !browser) return "Unknown device";
  return `${browser || "Browser"} on ${os || "unknown OS"}${isMobile ? " (mobile)" : ""}`;
}

/** Collect who/where/what for a login request. Never throws. */
export async function getLoginContext(req) {
  const ip = clientIp(req);
  const userAgent = String(req.headers["user-agent"] || "").slice(0, 300);
  const device = describeDevice(userAgent, req.headers["x-client-platform"]);

  let location = null;
  let coords = null;
  const cfCity = req.headers["cf-ipcity"];
  const cfCountry = req.headers["cf-ipcountry"];
  if (cfCountry && cfCountry !== "XX") {
    location = [cfCity, req.headers["cf-region"], countryName(cfCountry)].filter(Boolean).join(", ");
    const cfLat = Number(req.headers["cf-iplatitude"]);
    const cfLng = Number(req.headers["cf-iplongitude"]);
    if (validCoord(cfLat, cfLng)) coords = { lat: cfLat, lng: cfLng, source: "ip" };
  } else if (isPrivateIp(ip)) {
    location = LOCAL_NETWORK;
  } else {
    const geo = await lookupGeo(ip);
    if (geo) location = [geo.city, geo.region, countryName(geo.country)].filter(Boolean).join(", ");
    if (Array.isArray(geo?.ll) && validCoord(Number(geo.ll[0]), Number(geo.ll[1]))) {
      coords = { lat: Number(geo.ll[0]), lng: Number(geo.ll[1]), source: "ip" };
    }
  }

  return { ip: ip || "unknown", userAgent, device, location: location || UNKNOWN_LOCATION, coords };
}

const LOCAL_NETWORK = "Local network";
const UNKNOWN_LOCATION = "Unknown location";

let regionNames;
function countryName(code) {
  if (!code || !/^[A-Z]{2}$/i.test(code)) return code || null;
  try {
    regionNames ||= new Intl.DisplayNames(["en"], { type: "region" });
    return regionNames.of(code.toUpperCase()) || code;
  } catch {
    return code;
  }
}

// Coordinates → "City, Region, Country", cached per ~1 km cell so each place is looked up once a day.
const placeCache = new Map();
const PLACE_TTL_MS = 24 * 60 * 60 * 1000;

async function reverseGeocode(lat, lng) {
  if (String(process.env.ACTIVITY_REVERSE_GEOCODE || "").toLowerCase() === "off") return null;
  const key = `${lat.toFixed(2)},${lng.toFixed(2)}`;
  const hit = placeCache.get(key);
  if (hit && hit.exp > Date.now()) return hit.place;

  let place = null;
  try {
    const googleKey = process.env.GOOGLE_MAPS_API_KEY;
    if (googleKey) {
      const { data } = await axios.get("https://maps.googleapis.com/maps/api/geocode/json", {
        params: { latlng: `${lat},${lng}`, result_type: "locality|administrative_area_level_2|administrative_area_level_1", language: "en", key: googleKey },
        timeout: 2500,
      });
      const comps = data?.results?.[0]?.address_components || [];
      const pick = (type) => comps.find((c) => c.types?.includes(type))?.long_name;
      place = [pick("locality") || pick("administrative_area_level_2"), pick("administrative_area_level_1"), pick("country")]
        .filter(Boolean)
        .join(", ");
    } else {
      // City-level only (zoom 10): never resolves to a street address.
      const { data } = await axios.get("https://nominatim.openstreetmap.org/reverse", {
        params: { lat, lon: lng, format: "jsonv2", zoom: 10, "accept-language": "en" },
        headers: { "User-Agent": "bins-app-activity-log/1.0" },
        timeout: 2500,
      });
      const a = data?.address || {};
      place = [a.city || a.town || a.village || a.county, a.state, a.country].filter(Boolean).join(", ");
    }
  } catch {
    place = null;
  }
  if (placeCache.size > 2000) placeCache.clear();
  placeCache.set(key, { place: place || null, exp: Date.now() + (place ? PLACE_TTL_MS : 10 * 60 * 1000) });
  return place || null;
}

const validCoord = (lat, lng) =>
  Number.isFinite(lat) && Number.isFinite(lng) && Math.abs(lat) <= 90 && Math.abs(lng) <= 180 && !(lat === 0 && lng === 0);

/**
 * When the IP says nothing about where the user is (localhost, private network,
 * proxy without forwarding headers), use the signed-in user's own device location
 * (what the app last reported to /user/latlongs), then their saved address.
 * Only for requests that are authenticated as `user` — never for failed logins,
 * where the person typing may not be the account owner.
 */
export async function withUserLocation(ctx, user) {
  if (!ctx || !user?._id) return ctx;
  if (ctx.location && ctx.location !== LOCAL_NETWORK && ctx.location !== UNKNOWN_LOCATION) return ctx;
  try {
    let src = user;
    if (src.currentlat === undefined && src.address === undefined) {
      src = (await User.findById(user._id).select("currentlat currentlng lat lng address").lean()) || {};
    }
    const lat = Number(src.currentlat);
    const lng = Number(src.currentlng);
    let coords = null;
    let place = null;
    if (validCoord(lat, lng)) {
      coords = { lat, lng, source: "profile" };
      place = await reverseGeocode(lat, lng);
    }
    if (validCoord(Number(src.lat), Number(src.lng))) {
      if (!coords) coords = { lat: Number(src.lat), lng: Number(src.lng), source: "profile" };
      if (!place) place = await reverseGeocode(Number(src.lat), Number(src.lng));
    }
    if (!place && typeof src.address === "string" && src.address.trim()) place = src.address.trim().slice(0, 120);
    const next = place ? { ...ctx, location: place } : { ...ctx };
    if (!next.coords && coords) next.coords = coords;
    return next;
  } catch {
    return ctx;
  }
}

// ---------------------------------------------------------------------------
// Lock state
// ---------------------------------------------------------------------------

function lockState(user, now = Date.now()) {
  const sec = user?.loginSecurity || {};
  const lockUntil = sec.lockUntil ? new Date(sec.lockUntil).getTime() : 0;
  if (lockUntil > now) {
    return {
      locked: true,
      retryAfterSec: Math.ceil((lockUntil - now) / 1000),
      lockedUntil: new Date(lockUntil).toISOString(),
      attemptsRemaining: 0,
    };
  }
  const lastFailed = sec.lastFailedAt ? new Date(sec.lastFailedAt).getTime() : 0;
  const windowOpen = now - lastFailed < FAILED_ATTEMPT_WINDOW_MINUTES * 60 * 1000;
  // A lock that has expired resets the counter.
  const counted = windowOpen && !lockUntil ? sec.failedAttempts || 0 : 0;
  return {
    locked: false,
    retryAfterSec: 0,
    lockedUntil: null,
    attemptsRemaining: Math.max(0, MAX_FAILED_LOGIN_ATTEMPTS - counted),
  };
}

/** Public lock status for a phone number (used by the login page before sending an OTP). */
export async function getLoginStatusByPhone(phone) {
  const variants = phoneLookupVariants(phone);
  if (!variants.length) {
    return { locked: false, retryAfterSec: 0, lockedUntil: null, attemptsRemaining: MAX_FAILED_LOGIN_ATTEMPTS };
  }
  const user = await User.findOne({ phone: { $in: variants } }).select("loginSecurity").lean();
  return lockState(user);
}

/** Public lock status for an admin email (used by admin login while typing). */
export async function getLoginStatusByAdminEmail(email) {
  const normalized = String(email || "").trim().toLowerCase();
  if (!normalized) {
    return { locked: false, retryAfterSec: 0, lockedUntil: null, attemptsRemaining: MAX_FAILED_LOGIN_ATTEMPTS };
  }
  const user = await User.findOne({ email: normalized, role: "admin" }).select("loginSecurity").lean();
  const state = lockState(user);
  // Mask remaining-attempt counts while unlocked so unauthenticated callers cannot probe the admin email.
  return state.locked
    ? state
    : { locked: false, retryAfterSec: 0, lockedUntil: null, attemptsRemaining: MAX_FAILED_LOGIN_ATTEMPTS };
}

export function assertLoginNotLocked(user) {
  const state = lockState(user);
  if (state.locked) throw new LoginLockedError(state.retryAfterSec, state.lockedUntil);
}

/**
 * Record a wrong OTP. Returns the new state; when this attempt triggers the lock
 * the caller should throw LoginLockedError.
 */
export async function recordFailedLogin(user, ctx, { credential = "code", path = "/auth/verify-otp" } = {}) {
  const now = new Date();
  const windowStart = new Date(now.getTime() - FAILED_ATTEMPT_WINDOW_MINUTES * 60 * 1000);

  // Start a fresh count when the previous lock has expired or the last failure is stale.
  await User.updateOne(
    {
      _id: user._id,
      $or: [
        { "loginSecurity.lockUntil": { $ne: null, $lte: now } },
        { "loginSecurity.lastFailedAt": { $lt: windowStart } },
        { "loginSecurity.lastFailedAt": null },
      ],
    },
    { $set: { "loginSecurity.failedAttempts": 0, "loginSecurity.lockUntil": null } },
  );

  // Atomic increment so parallel wrong codes can't slip past the limit.
  const updated = await User.findOneAndUpdate(
    { _id: user._id },
    {
      $set: {
        "loginSecurity.lastFailedAt": now,
        "loginSecurity.lastFailedIp": ctx.ip,
        "loginSecurity.lastFailedLocation": ctx.location,
        "loginSecurity.lastFailedDevice": ctx.device,
      },
      $inc: { "loginSecurity.failedAttempts": 1, "loginSecurity.totalFailedAttempts": 1 },
      $push: {
        "loginSecurity.recentAttempts": {
          $each: [{ at: now, success: false, ip: ctx.ip, location: ctx.location, device: ctx.device }],
          $slice: -RECENT_LOGIN_HISTORY,
        },
      },
    },
    { new: true, projection: { loginSecurity: 1 } },
  ).lean();

  const nextCount = updated?.loginSecurity?.failedAttempts || 1;
  const reachedLimit = nextCount >= MAX_FAILED_LOGIN_ATTEMPTS;
  let lockUntil = null;
  let lockedNow = false;
  if (reachedLimit) {
    lockUntil = new Date(now.getTime() + LOGIN_LOCK_MINUTES * 60 * 1000);
    // Only the request that sets the lock sends the "locked" alert.
    const res = await User.updateOne(
      { _id: user._id, $or: [{ "loginSecurity.lockUntil": null }, { "loginSecurity.lockUntil": { $lte: now } }] },
      { $set: { "loginSecurity.lockUntil": lockUntil } },
    );
    lockedNow = res.modifiedCount === 1;
    if (!lockedNow) {
      const current = await User.findById(user._id).select("loginSecurity.lockUntil").lean();
      lockUntil = current?.loginSecurity?.lockUntil ? new Date(current.loginSecurity.lockUntil) : lockUntil;
    }
  }

  logger.warn("auth.login.failed_attempt", {
    userId: String(user._id),
    attempt: nextCount,
    locked: reachedLimit,
    ip: ctx.ip,
    device: ctx.device,
  });

  const logged = logActivity({
    user,
    action: reachedLimit ? "auth.locked" : "auth.login_failed",
    category: "auth",
    description: reachedLimit
      ? `Wrong login ${credential} (attempt ${nextCount}) — account locked for ${LOGIN_LOCK_MINUTES} minutes`
      : `Wrong login ${credential} (attempt ${nextCount} of ${MAX_FAILED_LOGIN_ATTEMPTS})`,
    success: false,
    method: "POST",
    path,
    ctx,
    meta: { attempt: nextCount },
  });

  if (!reachedLimit || lockedNow) {
    // The alert's "Not you?" link points at this attempt's activity entry.
    logged.then((entry) =>
      notifyUser(user, reachedLimit ? "locked" : "failed", ctx, {
        attempt: nextCount,
        attemptsRemaining: Math.max(0, MAX_FAILED_LOGIN_ATTEMPTS - nextCount),
        credential,
        activityId: entry?._id,
      }),
    );
  }

  return {
    locked: reachedLimit,
    attemptsRemaining: Math.max(0, MAX_FAILED_LOGIN_ATTEMPTS - nextCount),
    retryAfterSec: lockUntil ? Math.max(1, Math.ceil((lockUntil.getTime() - now.getTime()) / 1000)) : 0,
    lockedUntil: lockUntil ? lockUntil.toISOString() : null,
  };
}

export async function recordSuccessfulLogin(
  user,
  ctx,
  { notify = true, description = "Signed in with a one-time code", path = "/auth/verify-otp" } = {},
) {
  ctx = await withUserLocation(ctx, user);
  const now = new Date();
  await User.updateOne(
    { _id: user._id },
    {
      $set: {
        lastLogin: now,
        "loginSecurity.failedAttempts": 0,
        "loginSecurity.lockUntil": null,
        "loginSecurity.lastLoginAt": now,
        "loginSecurity.lastLoginIp": ctx.ip,
        "loginSecurity.lastLoginLocation": ctx.location,
        "loginSecurity.lastLoginDevice": ctx.device,
      },
      $inc: { "loginSecurity.loginCount": 1 },
      $push: {
        "loginSecurity.recentAttempts": {
          $each: [{ at: now, success: true, ip: ctx.ip, location: ctx.location, device: ctx.device }],
          $slice: -RECENT_LOGIN_HISTORY,
        },
      },
    },
  );
  const logged = logActivity({
    user,
    action: "auth.login",
    category: "auth",
    description,
    method: "POST",
    path,
    statusCode: 200,
    ctx,
  });
  if (notify) logged.then((entry) => notifyUser(user, "success", ctx, { activityId: entry?._id }));
  // The enriched context (location / coords) is reused for the login session row.
  return ctx;
}

// ---------------------------------------------------------------------------
// Alerts (email + SMS). Fire-and-forget: never slows or breaks the login itself.
// ---------------------------------------------------------------------------

function escapeHtml(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
}

function formatTime(date) {
  return `${date.toUTCString().replace("GMT", "UTC")}`;
}

function buildAlert(kind, ctx, extra, when) {
  const word = extra.credential === "password" ? "password" : "code";
  const secureUrl = secureAccountUrl(extra.activityId);
  const time = formatTime(when);
  const common = {
    secureUrl,
    firstName: String(extra.name || "").trim().split(/\s+/)[0] || "",
    rows: [
      ["When", time],
      ["Device", ctx.device],
      ["Location", ctx.location],
      ["IP address", ctx.ip],
    ],
  };

  if (kind === "success") {
    return {
      ...common,
      subject: "New sign-in to your BINS APP account",
      preheader: `Signed in from ${ctx.device}, ${ctx.location}. Not you? Secure your account.`,
      sms: `BINS APP: New login to your account from ${ctx.device}, ${ctx.location} at ${time}. Not you? ${secureUrl}`,
      badge: "New sign-in",
      heading: "Was this you?",
      intro: "Your BINS APP account was just signed in to. Please check the details below.",
      tone: { accent: "#059669", soft: "#ecfdf5", border: "#a7f3d0", text: "#065f46" },
      youLine: "If this was you, there's nothing else to do.",
    };
  }
  if (kind === "locked") {
    return {
      ...common,
      subject: "Your BINS APP account is temporarily locked",
      preheader: `${MAX_FAILED_LOGIN_ATTEMPTS} wrong login ${word}s — sign-in locked for ${LOGIN_LOCK_MINUTES} minutes.`,
      sms: `BINS APP: ${MAX_FAILED_LOGIN_ATTEMPTS} wrong login ${word}s were entered from ${ctx.device}, ${ctx.location}. Login is locked for ${LOGIN_LOCK_MINUTES} min. Not you? ${secureUrl}`,
      badge: "Account locked",
      heading: "Sign-in locked for your protection",
      intro: `${MAX_FAILED_LOGIN_ATTEMPTS} wrong login ${word}s were entered for your account, so sign-in is paused for ${LOGIN_LOCK_MINUTES} minutes.`,
      tone: { accent: "#dc2626", soft: "#fef2f2", border: "#fecaca", text: "#991b1b" },
      youLine: `If this was you, wait ${LOGIN_LOCK_MINUTES} minutes and request a new code.`,
      rows: [...common.rows, ["Unlocks", `in ${LOGIN_LOCK_MINUTES} minutes`]],
    };
  }
  return {
    ...common,
    subject: "Failed sign-in attempt on your BINS APP account",
    preheader: `A wrong login ${word} was entered from ${ctx.device}, ${ctx.location}.`,
    sms: `BINS APP: Someone just tried to log in to your account with a wrong ${word} from ${ctx.device}, ${ctx.location}. ${extra.attemptsRemaining} attempt(s) left before a ${LOGIN_LOCK_MINUTES}-min lock. Not you? ${secureUrl}`,
    badge: "Failed attempt",
    heading: "Someone entered a wrong login code",
    intro: `A wrong login ${word} was just entered for your account.`,
    tone: { accent: "#d97706", soft: "#fffbeb", border: "#fde68a", text: "#92400e" },
    youLine: "If this was you, just try again with the latest code.",
    rows: [...common.rows, ["Attempts left", `${extra.attemptsRemaining} before a ${LOGIN_LOCK_MINUTES}-minute lock`]],
  };
}

function alertHtml(a) {
  const t = a.tone;
  const rows = a.rows
    .map(
      ([k, v], i) =>
        `<tr><td style="padding:10px 16px;${i ? "border-top:1px solid #eef2f6;" : ""}color:#64748b;font-size:12px;text-transform:uppercase;letter-spacing:.04em;white-space:nowrap;width:110px">${escapeHtml(k)}</td><td style="padding:10px 16px;${i ? "border-top:1px solid #eef2f6;" : ""}color:#0f172a;font-size:14px;font-weight:600">${escapeHtml(v)}</td></tr>`,
    )
    .join("");
  const greet = a.firstName ? `Hi ${escapeHtml(a.firstName)},` : "Hi,";
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light"><title>${escapeHtml(a.subject)}</title></head>
<body style="margin:0;padding:0;background:#f1f5f9;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Arial,sans-serif">
<div style="display:none;max-height:0;overflow:hidden;opacity:0">${escapeHtml(a.preheader)}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f1f5f9;padding:28px 12px"><tr><td align="center">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px">
<tr><td style="padding:0 4px 14px"><span style="font-size:18px;font-weight:800;color:#0f172a;letter-spacing:-.01em">BINS<span style="color:#059669">APP</span></span><span style="float:right;font-size:12px;color:#94a3b8;line-height:26px">Security alert</span></td></tr>
<tr><td style="background:#ffffff;border:1px solid #e2e8f0;border-radius:16px;overflow:hidden">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0">
<tr><td style="height:4px;background:${t.accent};font-size:0;line-height:0">&nbsp;</td></tr>
<tr><td style="padding:28px 28px 8px">
<span style="display:inline-block;background:${t.soft};border:1px solid ${t.border};color:${t.text};font-size:11px;font-weight:700;letter-spacing:.06em;text-transform:uppercase;padding:5px 10px;border-radius:999px">${escapeHtml(a.badge)}</span>
<h1 style="margin:16px 0 8px;font-size:22px;line-height:1.3;color:#0f172a;font-weight:800">${escapeHtml(a.heading)}</h1>
<p style="margin:0 0 4px;color:#334155;font-size:14px;line-height:1.6">${greet}</p>
<p style="margin:0;color:#475569;font-size:14px;line-height:1.6">${escapeHtml(a.intro)}</p>
</td></tr>
<tr><td style="padding:18px 28px 6px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:12px">${rows}</table>
</td></tr>
<tr><td style="padding:20px 28px 4px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr>
<td style="padding:14px 16px;background:#f0fdf4;border:1px solid #bbf7d0;border-radius:12px;color:#166534;font-size:13px;line-height:1.5"><strong>Yes, it was me</strong><br>${escapeHtml(a.youLine)}</td>
</tr></table>
</td></tr>
<tr><td style="padding:12px 28px 4px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr>
<td style="padding:16px;background:#fef2f2;border:1px solid #fecaca;border-radius:12px">
<p style="margin:0 0 4px;color:#991b1b;font-size:13px;font-weight:700">No, this wasn't me</p>
<p style="margin:0 0 14px;color:#7f1d1d;font-size:13px;line-height:1.5">Tell us right away. Our security team is alerted instantly and will help you lock down your account.</p>
<a href="${escapeHtml(a.secureUrl)}" style="display:inline-block;background:#dc2626;color:#ffffff;text-decoration:none;padding:11px 20px;border-radius:10px;font-size:14px;font-weight:700">Secure my account</a>
</td></tr></table>
</td></tr>
<tr><td style="padding:22px 28px 26px">
<p style="margin:0 0 8px;color:#0f172a;font-size:13px;font-weight:700">Keep your account safe</p>
<p style="margin:0;color:#64748b;font-size:13px;line-height:1.7">&bull; BINS APP will <strong>never</strong> ask for your login code — by phone, chat or email.<br>&bull; Never share a code someone else sends you or asks you to read out.<br>&bull; The link above works for ${SECURITY_REPORT_TTL_DAYS} days.</p>
</td></tr>
</table>
</td></tr>
<tr><td style="padding:16px 8px;text-align:center;color:#94a3b8;font-size:11px;line-height:1.6">This is an automatic security alert for your BINS APP account. You can't turn these off — they protect your account.<br>&copy; ${new Date().getUTCFullYear()} BINS APP</td></tr>
</table>
</td></tr></table>
</body></html>`;
}

function notifyUser(user, kind, ctx, extra = {}) {
  // Fixed-OTP test numbers get alerts too: several are real team phones. A fake number
  // just fails at the SMS provider and is logged below.
  const alert = buildAlert(kind, ctx, { ...extra, name: user.name }, new Date());
  const meta = { userId: String(user._id), kind };

  if (user.phone) {
    sendSMS({ to: user.phone, body: alert.sms, type: "security_alert", metadata: meta }).catch((err) =>
      logger.error("auth.login.alert_sms_failed", { ...meta, error: err?.message }),
    );
  }
  if (user.email && !/deleted/i.test(user.email)) {
    sendEmail({
      to: user.email,
      subject: alert.subject,
      text: `${alert.heading}\n\n${alert.intro}\n\n${alert.rows.map(([k, v]) => `${k}: ${v}`).join("\n")}\n\nYes, it was me: ${alert.youLine}\nNo, this wasn't me: secure your account now: ${alert.secureUrl}\n\nBINS APP will never ask for your login code.`,
      html: alertHtml(alert),
    })
      .then((r) => {
        if (!r?.success) logger.error("auth.login.alert_email_failed", { ...meta, error: r?.error });
      })
      .catch((err) => logger.error("auth.login.alert_email_failed", { ...meta, error: err?.message }));
  }
}
