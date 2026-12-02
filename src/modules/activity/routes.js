import express from "express";
import rateLimit from "express-rate-limit";
import { authenticate, admin } from "../../middlewares/auth.js";
import {
  getMyActivity,
  getMyActivityById,
  recordClientEvent,
  adminListActivity,
  adminGetActivity,
  adminPresence,
  adminDailyActive,
  adminActiveUsers,
} from "./controller.js";

const router = express.Router();

const eventLimiter = rateLimit({ windowMs: 60 * 1000, max: 20, standardHeaders: true, legacyHeaders: false });

/**
 * @swagger
 * /api/activity/me:
 *   get:
 *     summary: The signed-in user's own activity log (logins, orders, profile changes…)
 *     tags: [Activity]
 *     parameters:
 *       - { in: query, name: page, schema: { type: integer } }
 *       - { in: query, name: limit, schema: { type: integer } }
 *       - { in: query, name: category, schema: { type: string } }
 *       - { in: query, name: search, schema: { type: string } }
 *       - { in: query, name: from, schema: { type: string } }
 *       - { in: query, name: to, schema: { type: string } }
 */
router.get("/me", authenticate, getMyActivity);
router.get("/me/:id", authenticate, getMyActivityById);
/** POST /api/activity/event { action: "logout" } — client-side events (logout). */
router.post("/event", eventLimiter, authenticate, recordClientEvent);

/**
 * @swagger
 * /api/activity/admin/logs:
 *   get:
 *     summary: All users' activity (admin). Filters userId, role, category, source, success, search, from, to.
 *     tags: [Activity]
 */
router.get("/admin/logs", authenticate, admin, adminListActivity);
router.get("/admin/logs/:id", authenticate, admin, adminGetActivity);
/** Online now + active today; the same payload is pushed live as socket `admin:presence`. */
router.get("/admin/presence", authenticate, admin, adminPresence);
router.get("/admin/daily-active", authenticate, admin, adminDailyActive);
router.get("/admin/active-users", authenticate, admin, adminActiveUsers);

export default router;
