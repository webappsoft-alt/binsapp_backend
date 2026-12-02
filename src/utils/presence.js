import DailyActivity from "../models/DailyActivity.js";
import logger from "../config/logger.js";

/**
 * Live presence + daily active users.
 *
 *  - Online now: users with at least one open socket (web or mobile app), counted
 *    per user, so several tabs/devices are one person.
 *  - Active today: users with any authenticated request or socket connection
 *    today (DailyActivity rows, one per user per day).
 *
 * Admin sockets join the "admins" room; every change is pushed there as
 * `admin:presence` (debounced), so the admin dashboard updates in real time.
 */

const TZ = process.env.ACTIVITY_TIMEZONE || "UTC";
const ACTIVE_WRITE_THROTTLE_MS = 5 * 60 * 1000;
const BROADCAST_DEBOUNCE_MS = 1000;
const SNAPSHOT_CACHE_MS = 5000;
export const ADMINS_ROOM = "admins";

let ioRef = null;
/** userId -> { sockets:Set, name, roleLabel, since, device, location, source } */
const online = new Map();
/** userId -> last time we wrote DailyActivity (per day key) */
const lastActiveWrite = new Map();

export function registerPresenceIO(io) {
  ioRef = io;
}

export function dayKey(date = new Date()) {
  // en-CA formats as YYYY-MM-DD
  return new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit" }).format(date);
}

export function emitToAdmins(event, payload) {
  if (ioRef) ioRef.to(ADMINS_ROOM).emit(event, payload);
}

export function emitToUser(userId, event, payload) {
  if (ioRef && userId) ioRef.to(`user_${userId}`).emit(event, payload);
}

/**
 * Record that `user` used the system today. Writes at most once per user every
 * few minutes; a user's first activity of the day triggers a live broadcast.
 */
export function markUserActive(user, ctx = {}) {
  if (!user?._id) return;
  const roleLabel = roleLabelFor(user);
  const id = String(user._id);
  const day = dayKey();
  const key = `${day}:${id}`;
  const last = lastActiveWrite.get(key) || 0;
  if (Date.now() - last < ACTIVE_WRITE_THROTTLE_MS) return;
  lastActiveWrite.set(key, Date.now());
  if (lastActiveWrite.size > 20000) {
    // drop yesterday's keys
    for (const k of lastActiveWrite.keys()) if (!k.startsWith(day)) lastActiveWrite.delete(k);
  }
  const now = new Date();
  DailyActivity.updateOne(
    { day, user: user._id },
    {
      $setOnInsert: { firstSeen: now },
      $set: { lastSeen: now, roleLabel, lastIp: ctx.ip || "", lastDevice: ctx.device || "" },
      $inc: { hits: 1 },
    },
    { upsert: true },
  )
    .then((r) => {
      if (r.upsertedCount) scheduleBroadcast();
    })
    .catch((error) => {
      lastActiveWrite.delete(key);
      if (error?.code !== 11000) logger.warn("daily activity write failed", { error: error?.message });
    });
}

/** customer | provider | company | admin | guest */
export function roleLabelFor(user) {
  if (!user) return "guest";
  const role = String(user.role || "").toLowerCase();
  if (role === "admin" || role === "superadmin" || String(user.type || "").toLowerCase() === "admin") return "admin";
  if (role === "renter") return "provider";
  if (user.access_types === "company" || user.company) return "company";
  if (role === "rentee") return "customer";
  return role || "guest";
}

/** Call on socket connect. `ctx` = { ip, device, location }. */
export function presenceConnect(socket, ctx = {}) {
  const user = socket.user;
  if (!user?._id || socket.orderId) return; // hired-driver sessions are not counted
  const id = String(user._id);
  const roleLabel = roleLabelFor(user);
  if (roleLabel === "admin") socket.join(ADMINS_ROOM);

  let entry = online.get(id);
  if (!entry) {
    entry = {
      sockets: new Set(),
      _id: id,
      name: user.name || user.email || user.phone || "User",
      email: user.email || "",
      image: user.image || user.profileImage || "",
      roleLabel,
      since: new Date().toISOString(),
    };
    online.set(id, entry);
  }
  entry.sockets.add(socket.id);
  entry.lastSeen = new Date().toISOString();
  if (ctx.ip) presenceSetContext(socket, ctx);
  if (entry.sockets.size === 1) scheduleBroadcast();
}

/** Fill in IP / device / location once they are resolved (geo lookup is async). */
export function presenceSetContext(socket, ctx = {}) {
  const user = socket.user;
  if (!user?._id || socket.orderId) return;
  const entry = online.get(String(user._id));
  if (entry?.sockets.has(socket.id)) {
    entry.device = ctx.device || entry.device || "";
    entry.location = ctx.location || entry.location || "";
    entry.ip = ctx.ip || entry.ip || "";
    entry.source = /BINS mobile app/i.test(ctx.device || "") ? "mobile" : "web";
  }
  markUserActive(user, ctx);
}

export function presenceDisconnect(socket) {
  const id = socket.user?._id ? String(socket.user._id) : null;
  if (!id) return;
  const entry = online.get(id);
  if (!entry) return;
  entry.sockets.delete(socket.id);
  if (entry.sockets.size === 0) {
    online.delete(id);
    scheduleBroadcast();
  }
}

export function isOnline(userId) {
  return online.has(String(userId));
}

function countBy(list, key) {
  const out = { customer: 0, provider: 0, company: 0, admin: 0 };
  for (const item of list) {
    const k = item[key] || "guest";
    out[k] = (out[k] || 0) + 1;
  }
  return out;
}

let cached = null;
let cachedAt = 0;

/** { onlineNow, onlineByRole, activeToday, activeTodayByRole, onlineUsers[], day, generatedAt } */
export async function getPresenceSnapshot({ fresh = false, limit = 100 } = {}) {
  if (!fresh && cached && Date.now() - cachedAt < SNAPSHOT_CACHE_MS) return cached;
  const day = dayKey();
  const onlineList = Array.from(online.values())
    .map(({ sockets, ...rest }) => ({ ...rest, connections: sockets.size }))
    .filter((entry) => entry.roleLabel !== "admin");
  let byRole = [];
  try {
    byRole = await DailyActivity.aggregate([
      { $match: { day, roleLabel: { $ne: "admin" } } },
      { $group: { _id: "$roleLabel", n: { $sum: 1 } } },
    ]);
  } catch (error) {
    logger.warn("presence snapshot aggregate failed", { error: error?.message });
  }
  const activeTodayByRole = { customer: 0, provider: 0, company: 0, admin: 0 };
  let activeToday = 0;
  for (const r of byRole) {
    activeTodayByRole[r._id || "guest"] = r.n;
    activeToday += r.n;
  }
  onlineList.sort((a, b) => String(b.since).localeCompare(String(a.since)));
  cached = {
    day,
    timezone: TZ,
    onlineNow: onlineList.length,
    onlineByRole: countBy(onlineList, "roleLabel"),
    activeToday,
    activeTodayByRole,
    onlineUsers: onlineList.slice(0, limit),
    generatedAt: new Date().toISOString(),
  };
  cachedAt = Date.now();
  return cached;
}

let timer = null;
function scheduleBroadcast() {
  if (timer) return;
  timer = setTimeout(async () => {
    timer = null;
    if (!ioRef || !ioRef.sockets.adapter.rooms.get(ADMINS_ROOM)?.size) return;
    try {
      emitToAdmins("admin:presence", await getPresenceSnapshot({ fresh: true }));
    } catch (error) {
      logger.warn("presence broadcast failed", { error: error?.message });
    }
  }, BROADCAST_DEBOUNCE_MS);
}
