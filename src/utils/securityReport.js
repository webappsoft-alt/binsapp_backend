import crypto from "crypto";
import config from "../config/env.js";

/**
 * "Not you? Secure my account" links in login alerts.
 *
 * The link carries a short reference to the sign-in's activity-log entry plus an
 * HMAC, so it fits in an SMS, can't be guessed or forged, and only lets someone
 * report that one sign-in. It works without being signed in: whoever got the
 * alert may already have lost access to the account.
 */

export const SECURITY_REPORT_TTL_DAYS = 14;
export const REPORTABLE_ACTIONS = ["auth.login", "auth.login_failed", "auth.locked"];

function sign(id) {
  const secret = String(config.get("jwtSecret") || process.env.JWT_SECRET || "");
  return crypto.createHmac("sha256", secret).update(`security-report:${id}`).digest("hex").slice(0, 20);
}

export function makeReportRef(activityId) {
  if (!activityId) return null;
  const id = String(activityId);
  return `${id}.${sign(id)}`;
}

/** Returns the activity-log id when the reference is genuine, otherwise null. */
export function parseReportRef(ref) {
  const m = /^([a-f0-9]{24})\.([a-f0-9]{20})$/i.exec(String(ref || "").trim());
  if (!m) return null;
  const expected = Buffer.from(sign(m[1]));
  const given = Buffer.from(m[2].toLowerCase());
  if (expected.length !== given.length || !crypto.timingSafeEqual(expected, given)) return null;
  return m[1];
}

export function secureAccountUrl(activityId) {
  const ref = makeReportRef(activityId);
  const configuredBase = String(config.get("frontendUrl") || "").replace(/\/$/, "");
  let base = configuredBase;
  if (config.get("env") === "production") {
    try {
      const hostname = new URL(configuredBase).hostname;
      if (hostname === "localhost" || hostname.endsWith(".localhost") || hostname === "127.0.0.1" || hostname === "::1") {
        base = "https://binsapp.ai";
      }
    } catch {
      base = "https://binsapp.ai";
    }
  }
  return ref ? `${base}/secure-account?ref=${ref}` : `${base}/contact`;
}
