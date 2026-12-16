import mongoose from "mongoose";
import ActivityLog from "../../models/ActivityLog.js";
import DailyActivity from "../../models/DailyActivity.js";
import User from "../../models/User.js";
import { logActivity } from "../../utils/activityLogger.js";
import { getPresenceSnapshot, dayKey } from "../../utils/presence.js";
import { DIFF_ACTIONS } from "../../utils/activityDiff.js";
import { BadRequestError, NotFoundError } from "../../utils/apiError.js";
import { revokeSessions } from "../../utils/loginSessions.js";

const CATEGORIES = ["auth", "order", "profile", "payment", "chat", "equipment", "company", "support", "review", "admin", "other"];
const ROLES = ["customer", "provider", "company", "admin"];
/** Client-reported events a user may record about themselves. */
const CLIENT_EVENTS = {
  logout: ["auth.logout", "auth", "Logged out"],
};

const isId = (v) => mongoose.isValidObjectId(String(v || ""));
const escapeRegex = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function paging(query, maxLimit = 100) {
  const page = Math.max(1, parseInt(query.page, 10) || 1);
  const limit = Math.min(maxLimit, Math.max(1, parseInt(query.limit, 10) || 20));
  return { page, limit, skip: (page - 1) * limit };
}

function dateRange(query) {
  const range = {};
  if (query.from) {
    const d = new Date(query.from);
    if (!Number.isNaN(d.getTime())) range.$gte = d;
  }
  if (query.to) {
    const d = new Date(query.to);
    if (!Number.isNaN(d.getTime())) {
      // A bare date (YYYY-MM-DD) means "until the end of that day".
      if (/^\d{4}-\d{2}-\d{2}$/.test(String(query.to))) d.setUTCHours(23, 59, 59, 999);
      range.$lte = d;
    }
  }
  return Object.keys(range).length ? range : null;
}

function baseFilter(query) {
  // Update entries without a recorded change are system syncs (e.g. push-token refresh), not user actions.
  const filter = { $nor: [{ action: { $in: DIFF_ACTIONS }, "meta.changes": { $exists: false } }] };
  if (CATEGORIES.includes(query.category)) filter.category = query.category;
  if (["web", "mobile", "socket", "system"].includes(query.source)) filter.source = query.source;
  if (query.success === "true") filter.success = true;
  if (query.success === "false") filter.success = false;
  const range = dateRange(query);
  if (range) filter.createdAt = range;
  return filter;
}

async function categoryCounts(match) {
  const rows = await ActivityLog.aggregate([{ $match: match }, { $group: { _id: "$category", n: { $sum: 1 } } }]);
  return Object.fromEntries(rows.map((r) => [r._id || "other", r.n]));
}

/* ── Current user ─────────────────────────────────────────────────────── */

/** GET /api/activity/me */
export async function getMyActivity(req, res, next) {
  try {
    const { page, limit, skip } = paging(req.query, 50);
    const userId = new mongoose.Types.ObjectId(String(req.user._id));
    const filter = { user: userId, ...baseFilter(req.query) };
    if (req.query.search) {
      const re = new RegExp(escapeRegex(String(req.query.search).slice(0, 80)), "i");
      filter.$or = [{ description: re }, { ip: re }, { location: re }, { device: re }];
    }

    const [logs, total, byCategory, me] = await Promise.all([
      ActivityLog.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit).select("-actorEmail -actorPhone").lean(),
      ActivityLog.countDocuments(filter),
      categoryCounts({ user: userId, $nor: baseFilter({}).$nor }),
      User.findById(userId).select("name lastLogin loginSecurity.lastLoginAt loginSecurity.lastLoginIp loginSecurity.lastLoginLocation loginSecurity.lastLoginDevice loginSecurity.loginCount loginSecurity.totalFailedAttempts loginSecurity.lastFailedAt loginSecurity.lastFailedIp loginSecurity.lastFailedLocation loginSecurity.lastFailedDevice").lean(),
    ]);

    const sec = me?.loginSecurity || {};
    return res.status(200).json({
      success: true,
      data: {
        logs,
        pagination: { page, limit, total, totalPages: Math.max(1, Math.ceil(total / limit)) },
        stats: { total: Object.values(byCategory).reduce((a, b) => a + b, 0), byCategory },
        security: {
          lastLogin: me?.lastLogin || sec.lastLoginAt || null,
          lastLoginIp: sec.lastLoginIp || null,
          lastLoginLocation: sec.lastLoginLocation || null,
          lastLoginDevice: sec.lastLoginDevice || null,
          loginCount: sec.loginCount || 0,
          totalFailedAttempts: sec.totalFailedAttempts || 0,
          lastFailedAt: sec.lastFailedAt || null,
          lastFailedIp: sec.lastFailedIp || null,
          lastFailedLocation: sec.lastFailedLocation || null,
          lastFailedDevice: sec.lastFailedDevice || null,
        },
      },
    });
  } catch (error) {
    next(error);
  }
}

/** GET /api/activity/me/:id */
export async function getMyActivityById(req, res, next) {
  try {
    if (!isId(req.params.id)) throw new BadRequestError("Invalid activity id");
    const log = await ActivityLog.findOne({ _id: req.params.id, user: req.user._id }).select("-actorEmail -actorPhone").lean();
    if (!log) throw new NotFoundError("Activity not found");
    return res.status(200).json({ success: true, data: log });
  } catch (error) {
    next(error);
  }
}

/** POST /api/activity/event { action: "logout" } */
export async function recordClientEvent(req, res, next) {
  try {
    const rule = CLIENT_EVENTS[String(req.body?.action || "")];
    if (!rule) throw new BadRequestError("Unknown activity event");
    const [action, category, description] = rule;
    await logActivity({ user: req.user, action, category, description, method: "POST", path: "/activity/event", req });
    // The user logged out on this device: close its login session.
    if (req.body?.action === "logout" && req.sessionId) {
      await revokeSessions(req.user._id, { sid: req.sessionId }, { by: "user", reason: "logout" }).catch(() => {});
    }
    return res.status(201).json({ success: true });
  } catch (error) {
    next(error);
  }
}

/* ── Admin ────────────────────────────────────────────────────────────── */

/** GET /api/activity/admin/logs */
export async function adminListActivity(req, res, next) {
  try {
    const { page, limit, skip } = paging(req.query, 100);
    const filter = baseFilter(req.query);
    if (isId(req.query.userId)) filter.user = new mongoose.Types.ObjectId(String(req.query.userId));
    if (ROLES.includes(req.query.role)) filter.roleLabel = req.query.role;
    if (req.query.search) {
      const term = String(req.query.search).slice(0, 80);
      const re = new RegExp(escapeRegex(term), "i");
      filter.$or = [
        { actorName: re },
        { actorEmail: re },
        { actorPhone: re },
        { description: re },
        { action: re },
        { ip: re },
        { location: re },
        { path: re },
      ];
    }

    const today = new Date();
    today.setUTCHours(0, 0, 0, 0);
    const statsMatch = { ...filter };
    delete statsMatch.roleLabel;

    const [logs, total, byRoleRows, todayCount, failedCount] = await Promise.all([
      ActivityLog.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit).lean(),
      ActivityLog.countDocuments(filter),
      ActivityLog.aggregate([{ $match: statsMatch }, { $group: { _id: "$roleLabel", n: { $sum: 1 } } }]),
      ActivityLog.countDocuments({ ...filter, createdAt: { ...(filter.createdAt || {}), $gte: today } }),
      ActivityLog.countDocuments({ ...filter, success: false }),
    ]);

    const byRole = Object.fromEntries(byRoleRows.map((r) => [r._id || "guest", r.n]));
    return res.status(200).json({
      success: true,
      data: {
        logs,
        pagination: { page, limit, total, totalPages: Math.max(1, Math.ceil(total / limit)) },
        stats: {
          total: Object.values(byRole).reduce((a, b) => a + b, 0),
          byRole,
          today: todayCount,
          failed: failedCount,
        },
      },
    });
  } catch (error) {
    next(error);
  }
}

/** GET /api/activity/admin/logs/:id — one entry plus the user's account summary. */
export async function adminGetActivity(req, res, next) {
  try {
    if (!isId(req.params.id)) throw new BadRequestError("Invalid activity id");
    const log = await ActivityLog.findById(req.params.id).lean();
    if (!log) throw new NotFoundError("Activity not found");
    const user = log.user
      ? await User.findById(log.user)
          .select("name email phone role type access_types status image createdAt lastLogin loginSecurity company")
          .lean()
      : null;
    return res.status(200).json({ success: true, data: { log, user } });
  } catch (error) {
    next(error);
  }
}

/** GET /api/activity/admin/presence — online now + active today (same payload as the socket push). */
export async function adminPresence(req, res, next) {
  try {
    return res.status(200).json({ success: true, data: await getPresenceSnapshot({ fresh: true }) });
  } catch (error) {
    next(error);
  }
}

/** GET /api/activity/admin/daily-active?days=14 — active users per day, split by role. */
export async function adminDailyActive(req, res, next) {
  try {
    const days = Math.min(90, Math.max(1, parseInt(req.query.days, 10) || 14));
    const keys = [];
    for (let i = days - 1; i >= 0; i -= 1) keys.push(dayKey(new Date(Date.now() - i * 24 * 60 * 60 * 1000)));
    const rows = await DailyActivity.aggregate([
      { $match: { day: { $in: keys }, roleLabel: { $ne: "admin" } } },
      { $group: { _id: { day: "$day", role: "$roleLabel" }, n: { $sum: 1 } } },
    ]);
    const byDay = new Map(keys.map((k) => [k, { day: k, total: 0, customer: 0, provider: 0, company: 0, admin: 0 }]));
    for (const r of rows) {
      const entry = byDay.get(r._id.day);
      if (!entry) continue;
      entry[r._id.role || "guest"] = (entry[r._id.role || "guest"] || 0) + r.n;
      entry.total += r.n;
    }
    return res.status(200).json({ success: true, data: Array.from(byDay.values()) });
  } catch (error) {
    next(error);
  }
}

/** GET /api/activity/admin/active-users?day=YYYY-MM-DD&role=&page=&limit= */
export async function adminActiveUsers(req, res, next) {
  try {
    const { page, limit, skip } = paging(req.query, 100);
    const day = /^\d{4}-\d{2}-\d{2}$/.test(String(req.query.day || "")) ? req.query.day : dayKey();
    const filter = { day, roleLabel: { $ne: "admin" } };
    if (ROLES.includes(req.query.role) && req.query.role !== "admin") filter.roleLabel = req.query.role;
    const [rows, total] = await Promise.all([
      DailyActivity.find(filter)
        .sort({ lastSeen: -1 })
        .skip(skip)
        .limit(limit)
        .populate("user", "name email phone role image status")
        .lean(),
      DailyActivity.countDocuments(filter),
    ]);
    return res.status(200).json({
      success: true,
      data: { day, rows, pagination: { page, limit, total, totalPages: Math.max(1, Math.ceil(total / limit)) } },
    });
  } catch (error) {
    next(error);
  }
}
