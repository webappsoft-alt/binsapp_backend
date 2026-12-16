import crypto from "crypto";
import LoginSession from "../models/LoginSession.js";
import User from "../models/User.js";
import logger from "../config/logger.js";

/*
 * Login sessions (one per device). Used by:
 *  - auth/service.js verifyOtp  -> createLoginSession, sid goes into the JWTs
 *  - middlewares/auth.js         -> isSessionActive / touchSession on every request
 *  - admin "Logins & devices"    -> list / sign out one / sign out all / delete
 */

const ACTIVE_CACHE_MS = 15_000;
const TOUCH_EVERY_MS = 5 * 60 * 1000;
const activeCache = new Map(); // sid -> { active, at }
const lastTouch = new Map(); // sid -> ms

function deviceTypeOf(device = "", userAgent = "") {
  if (/BINS mobile app/i.test(device)) return "app";
  if (/iPad|Tablet/i.test(userAgent)) return "tablet";
  if (/Mobi|iPhone|Android/i.test(userAgent)) return "mobile";
  if (userAgent) return "desktop";
  return "unknown";
}

export async function createLoginSession(user, ctx = {}, { method = "otp" } = {}) {
  try {
    const lat = Number(ctx?.coords?.lat);
    const lng = Number(ctx?.coords?.lng);
    const hasCoords = Number.isFinite(lat) && Number.isFinite(lng) && !(lat === 0 && lng === 0);
    const doc = await LoginSession.create({
      user: user._id,
      sid: crypto.randomUUID(),
      ip: ctx.ip || null,
      location: ctx.location || null,
      coords: hasCoords ? { lat, lng, source: ctx.coords.source || "ip" } : undefined,
      device: ctx.device || null,
      deviceType: deviceTypeOf(ctx.device, ctx.userAgent),
      userAgent: ctx.userAgent ? String(ctx.userAgent).slice(0, 300) : null,
      method,
    });
    activeCache.set(doc.sid, { active: true, at: Date.now() });
    return doc;
  } catch (err) {
    // Never block a login because the session row could not be written.
    logger.warn("loginSessions.create_failed", { error: err?.message });
    return null;
  }
}

/** true / false; tokens without a sid (issued before this feature) count as active. */
export async function isSessionActive(sid) {
  if (!sid) return true;
  const hit = activeCache.get(sid);
  if (hit && Date.now() - hit.at < ACTIVE_CACHE_MS) return hit.active;
  const doc = await LoginSession.findOne({ sid }).select("revokedAt").lean();
  // Unknown sid (row deleted by admin) = signed out.
  const active = Boolean(doc && !doc.revokedAt);
  if (activeCache.size > 5000) activeCache.delete(activeCache.keys().next().value);
  activeCache.set(sid, { active, at: Date.now() });
  return active;
}

/** Updates "last active" at most every 5 minutes per session. */
export function touchSession(sid) {
  if (!sid) return;
  const now = Date.now();
  if (now - (lastTouch.get(sid) || 0) < TOUCH_EVERY_MS) return;
  lastTouch.set(sid, now);
  if (lastTouch.size > 5000) lastTouch.delete(lastTouch.keys().next().value);
  LoginSession.updateOne({ sid, revokedAt: null }, { $set: { lastSeenAt: new Date(now) } }).catch(() => {});
}

async function kickSockets(userId, sids) {
  try {
    const { io } = await import("../socket/socket.js");
    if (!io) return;
    for (const sid of sids) {
      io.to(`session_${sid}`).emit("force-logout", { sid, reason: "signed_out" });
    }
  } catch {
    /* socket not ready: the next API call gets a 401 anyway */
  }
}

/** Signs out sessions matching `filter` (always scoped to one user). Returns how many. */
export async function revokeSessions(userId, filter = {}, { by = "admin", reason = null } = {}) {
  const query = { user: userId, revokedAt: null, ...filter };
  const rows = await LoginSession.find(query).select("sid").lean();
  if (!rows.length) return 0;
  const sids = rows.map((r) => r.sid);
  await LoginSession.updateMany(
    { sid: { $in: sids } },
    { $set: { revokedAt: new Date(), revokedBy: by, revokedReason: reason } },
  );
  for (const sid of sids) activeCache.set(sid, { active: false, at: Date.now() });
  await kickSockets(userId, sids);
  return sids.length;
}

/**
 * Sign out everywhere: revoke every session row AND every token issued before now
 * (covers old tokens that have no sid).
 */
export async function revokeAllSessions(userId, { by = "admin", reason = null } = {}) {
  const count = await revokeSessions(userId, {}, { by, reason });
  await User.updateOne({ _id: userId }, { $set: { "loginSecurity.sessionsRevokedAt": new Date() } });
  try {
    const { io } = await import("../socket/socket.js");
    io?.to(`user_${userId}`).emit("force-logout", { all: true, reason: "signed_out" });
  } catch {
    /* ignore */
  }
  return count;
}

export async function deleteSession(userId, sessionId) {
  const doc = await LoginSession.findOne({ _id: sessionId, user: userId }).lean();
  if (!doc) return null;
  if (!doc.revokedAt) await revokeSessions(userId, { _id: doc._id }, { by: "admin", reason: "deleted" });
  await LoginSession.deleteOne({ _id: doc._id });
  activeCache.set(doc.sid, { active: false, at: Date.now() });
  return doc;
}

export async function listSessions(userId, { limit = 100 } = {}) {
  return LoginSession.find({ user: userId }).sort({ createdAt: -1 }).limit(limit).lean();
}
