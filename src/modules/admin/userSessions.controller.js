import mongoose from "mongoose";
import config from "../../config/env.js";
import User from "../../models/User.js";
import LoginSession from "../../models/LoginSession.js";
import { BadRequestError, NotFoundError } from "../../utils/apiError.js";
import { logActivity } from "../../utils/activityLogger.js";
import { invalidateAuthUserCache } from "../../middlewares/auth.js";
import { listSessions, revokeSessions, revokeAllSessions, deleteSession } from "../../utils/loginSessions.js";

/*
 * Admin → customer / owner details → "Logins & devices".
 *   GET    /api/admin/users/:id/sessions                   list (newest first) + summary
 *   POST   /api/admin/users/:id/sessions/:sessionId/logout sign out one device
 *   POST   /api/admin/users/:id/sessions/logout-all        sign out everywhere
 *   DELETE /api/admin/users/:id/sessions/:sessionId        sign out + remove the row
 */

const ONLINE_MS = 5 * 60 * 1000;

function statusOf(s, now, maxIdleMs) {
  if (s.revokedAt) {
    if (s.revokedBy === "user") return "logged_out";
    return "signed_out_by_admin";
  }
  const seen = new Date(s.lastSeenAt || s.createdAt).getTime();
  if (now - seen > maxIdleMs) return "expired";
  if (now - seen < ONLINE_MS) return "online";
  return "signed_in";
}

async function loadUser(id) {
  if (!mongoose.Types.ObjectId.isValid(id)) throw new BadRequestError("Invalid user id");
  const user = await User.findById(id).select("name email phone loginSecurity.sessionsRevokedAt").lean();
  if (!user) throw new NotFoundError("User not found");
  return user;
}

function audit(req, target, description, meta = {}) {
  logActivity({
    user: req.user,
    action: "admin.user_sessions",
    category: "security",
    description: `${description} (${target.name || target.email || target.phone || target._id})`,
    method: req.method,
    path: req.originalUrl,
    statusCode: 200,
    meta: { targetUserId: String(target._id), ...meta },
    req,
  }).catch?.(() => {});
}

export async function getUserSessions(req, res, next) {
  try {
    const user = await loadUser(req.params.id);
    const now = Date.now();
    const maxIdleMs = Number(config.get("jwtRefreshExpiration")) || 7 * 24 * 60 * 60 * 1000;
    const rows = await listSessions(user._id, { limit: 200 });
    const sessions = rows.map((s) => ({
      _id: s._id,
      device: s.device || "Unknown device",
      deviceType: s.deviceType || "unknown",
      ip: s.ip,
      location: s.location,
      coords: s.coords?.lat != null && s.coords?.lng != null ? s.coords : null,
      method: s.method,
      createdAt: s.createdAt,
      lastSeenAt: s.lastSeenAt || s.createdAt,
      revokedAt: s.revokedAt,
      revokedBy: s.revokedBy,
      status: statusOf(s, now, maxIdleMs),
    }));
    const live = sessions.filter((s) => s.status === "online" || s.status === "signed_in");
    return res.status(200).json({
      success: true,
      data: {
        sessions,
        summary: {
          total: sessions.length,
          signedIn: live.length,
          online: sessions.filter((s) => s.status === "online").length,
          devices: new Set(live.map((s) => s.device)).size,
          locations: new Set(sessions.map((s) => s.location).filter(Boolean)).size,
          sessionsRevokedAt: user.loginSecurity?.sessionsRevokedAt || null,
        },
      },
    });
  } catch (error) {
    next(error);
  }
}

export async function logoutUserSession(req, res, next) {
  try {
    const user = await loadUser(req.params.id);
    const { sessionId } = req.params;
    if (!mongoose.Types.ObjectId.isValid(sessionId)) throw new BadRequestError("Invalid session id");
    const s = await LoginSession.findOne({ _id: sessionId, user: user._id }).lean();
    if (!s) throw new NotFoundError("Login not found");
    const count = await revokeSessions(user._id, { _id: s._id }, { by: "admin", reason: req.body?.reason || null });
    audit(req, user, `Signed out one device: ${s.device || "unknown"} (${s.location || "unknown location"})`, { sessionId });
    return res.status(200).json({ success: true, message: count ? "Device signed out" : "Already signed out", data: { count } });
  } catch (error) {
    next(error);
  }
}

export async function logoutAllUserSessions(req, res, next) {
  try {
    const user = await loadUser(req.params.id);
    const count = await revokeAllSessions(user._id, { by: "admin", reason: req.body?.reason || null });
    invalidateAuthUserCache(user._id);
    audit(req, user, `Signed out of every device (${count} active)`);
    return res.status(200).json({ success: true, message: "Signed out of every device", data: { count } });
  } catch (error) {
    next(error);
  }
}

export async function deleteUserSession(req, res, next) {
  try {
    const user = await loadUser(req.params.id);
    const { sessionId } = req.params;
    if (!mongoose.Types.ObjectId.isValid(sessionId)) throw new BadRequestError("Invalid session id");
    const doc = await deleteSession(user._id, sessionId);
    if (!doc) throw new NotFoundError("Login not found");
    audit(req, user, `Deleted a login record: ${doc.device || "unknown"} (${doc.location || "unknown location"})`, { sessionId });
    return res.status(200).json({ success: true, message: "Login removed" });
  } catch (error) {
    next(error);
  }
}
