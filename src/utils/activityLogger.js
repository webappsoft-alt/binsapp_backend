import ActivityLog from "../models/ActivityLog.js";
import logger from "../config/logger.js";
import { getLoginContext, withUserLocation } from "./loginSecurity.js";
import { matchHttpActivity, matchSocketActivity, extractTargetId } from "./activityRules.js";
import { markUserActive, emitToAdmins, emitToUser, roleLabelFor } from "./presence.js";
import { startDiff, finishDiff, describeChanges } from "./activityDiff.js";

/**
 * Activity log — "who did what, from where".
 *
 *  - activityHttpHook: Express middleware; records successful API writes and marks
 *    the caller active for today (any authenticated request).
 *  - attachSocketActivity: records important socket events (orders, chat, dispatch).
 *  - logActivity: direct calls (login, logout, failed login…).
 *
 * Every write is fire-and-forget: logging can never slow down or break a request.
 * New entries are pushed live to the user (`activity:new`) and to admins
 * (`admin:activity`).
 */

const INTERNAL_UA = /bins-admin-sidebar-counts/i;
const MOBILE_UA = /okhttp|dart|cfnetwork|expo|reactnative/i;

export { roleLabelFor as roleLabelOf };

function sourceOf(ctx, fallback = "web") {
  if (/BINS mobile app/i.test(ctx?.device || "") || MOBILE_UA.test(ctx?.userAgent || "")) return "mobile";
  return fallback;
}

function toLean(doc) {
  const o = doc?.toObject ? doc.toObject() : doc;
  return { ...o, _id: String(o._id), user: o.user ? String(o.user) : null };
}

/**
 * Write one activity entry. `ctx` is the result of getLoginContext (ip, device,
 * location, userAgent); pass `req` instead to have it collected here.
 */
export async function logActivity({
  user,
  action,
  category = "other",
  description = "",
  success = true,
  source,
  method = "",
  path = "",
  statusCode = null,
  meta,
  ctx,
  req,
}) {
  try {
    if (!user?._id || !action) return null;
    let context = ctx || (req ? await getLoginContext(req) : {});
    // Failed sign-ins may come from someone else: keep what the IP says for those.
    if (success && !String(action).startsWith("auth.login_failed") && action !== "auth.locked") {
      context = await withUserLocation(context, user);
    }
    const roleLabel = roleLabelFor(user);
    const doc = await ActivityLog.create({
      user: user._id,
      actorName: user.name || user.fullName || user.companyName || "",
      actorEmail: user.email || "",
      actorPhone: user.phone || "",
      role: user.role || "",
      roleLabel,
      action,
      category,
      description,
      success,
      source: source || sourceOf(context),
      method,
      path,
      statusCode,
      ip: context.ip || "",
      location: context.location || "",
      device: context.device || "",
      userAgent: context.userAgent || "",
      meta: meta && Object.keys(meta).length ? meta : undefined,
    });
    const payload = toLean(doc);
    emitToUser(user._id, "activity:new", payload);
    emitToAdmins("admin:activity", payload);
    return doc;
  } catch (error) {
    logger.warn("activity log write failed", { action, error: error?.message });
    return null;
  }
}

/** Mounted on /api: logs successful writes and keeps today's active-user list fresh. */
export function activityHttpHook(req, res, next) {
  const method = req.method;
  if (method === "OPTIONS" || method === "HEAD") return next();
  const ua = String(req.headers["user-agent"] || "");
  if (INTERNAL_UA.test(ua)) return next();

  const path = String(req.originalUrl || "").split("?")[0].replace(/^\/api/, "") || "/";
  const isWrite = method !== "GET";
  const rule = isWrite ? matchHttpActivity(method, path) : null;
  // Updates: snapshot the record before the handler changes it ("before" / "after").
  let diff = null;
  try {
    diff = rule ? startDiff(rule.action, req, path) : null;
  } catch {
    diff = null;
  }

  res.on("finish", () => {
    // req.user is set by route-level `authenticate`, so it is only known once the request is done.
    const user = req.user;
    if (!user?._id) return;
    (async () => {
      const ctx = await getLoginContext(req);
      markUserActive(user, ctx);
      if (!rule || res.statusCode >= 400) return;
      if (diff?.selfOnly && diff.id !== String(user._id)) return;

      let description = rule.description;
      const meta = {};
      const targetId = extractTargetId(path);
      if (targetId) meta.targetId = targetId;
      if (diff) {
        const changes = await finishDiff(diff, req.body);
        // Nothing the user can see changed (e.g. the app syncing its push token): not an activity.
        if (!changes.length) return;
        meta.changes = changes;
        description = describeChanges(rule.description, changes);
      }
      await logActivity({
        user,
        ...rule,
        description,
        method,
        path,
        statusCode: res.statusCode,
        ctx,
        meta: Object.keys(meta).length ? meta : undefined,
      });
    })().catch(() => {});
  });
  next();
}

/** Socket ctx: the handshake carries the same headers/IP as an HTTP request. */
export function socketContext(socket) {
  const hs = socket.handshake || {};
  return getLoginContext({ headers: hs.headers || {}, ip: hs.address, socket: {} }).then((ctx) =>
    withUserLocation(ctx, socket.user),
  );
}

function ackSucceeded(res) {
  if (res == null || typeof res !== "object") return true;
  if (res.success === false || res.status === false) return false;
  if (res.error && !res.success) return false;
  return true;
}

/**
 * Records important socket events. The ack callback is wrapped so the entry is
 * written with the real outcome (success / failure) once the handler answers.
 */
export function attachSocketActivity(socket) {
  // Hired-driver sessions (AssignOrder token) are not system users.
  if (socket.orderId || !socket.user?._id) return;
  let ctxPromise = null;
  const ctx = () => (ctxPromise ||= socketContext(socket));

  socket.use((packet, next) => {
    try {
      const [event, ...args] = packet;
      const rule = matchSocketActivity(event);
      if (rule) {
        const payload = args.find((a) => a && typeof a === "object");
        const targetId = extractTargetId(payload);
        const meta = targetId ? { targetId, event } : { event };
        const write = async (success) =>
          logActivity({ user: socket.user, ...rule, success, source: "socket", method: "SOCKET", path: event, ctx: await ctx(), meta });

        const last = packet.length - 1;
        if (last >= 1 && typeof packet[last] === "function") {
          const ack = packet[last];
          let done = false;
          packet[last] = (...resArgs) => {
            if (!done) {
              done = true;
              const ok = ackSucceeded(resArgs[0]);
              // Failed attempts are only interesting for orders/admin; skip noisy chat failures.
              if (ok || rule.category !== "chat") write(ok).catch(() => {});
            }
            return ack(...resArgs);
          };
        } else {
          write(true).catch(() => {});
        }
      }
    } catch {
      /* never block a socket event because of logging */
    }
    next();
  });
}
