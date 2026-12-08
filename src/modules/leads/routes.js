import express from "express";
import rateLimit from "express-rate-limit";
import { createDemoRequest, listLeads, updateLead } from "./controller.js";
import { authenticate, admin } from "../../middlewares/auth.js";

const router = express.Router();

/**
 * Public demo-request intake for the commercial landing page.
 * POST /api/leads/demo-request
 */
// Public form: limit spam (5 requests per 15 minutes per IP).
const demoRequestLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 5,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    success: false,
    message: "Too many requests. Please try again in a few minutes.",
  },
});

router.post("/demo-request", demoRequestLimiter, createDemoRequest);

router.get("/", authenticate, admin, listLeads);
router.put("/:id", authenticate, admin, updateLead);

export default router;
