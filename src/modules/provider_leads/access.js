import crypto from "crypto";
import ProviderLead from "../../models/ProviderLead.js";
import { NotFoundError } from "../../utils/apiError.js";

const idOf = (v) => String(v?._id || v || "");

/** Constant-time compare so the link token can't be guessed by timing. */
function sameToken(a, b) {
  if (!a || !b) return false;
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

/**
 * Who is asking about this lead?
 *   "admin" | "provider" | "customer" | "link" (private SMS link) | null
 */
export function leadRole(lead, { user = null, token = null } = {}) {
  if (!lead) return null;
  if (user) {
    if (user.role === "admin" || user.role === "superadmin") return "admin";
    if (idOf(lead.provider) === idOf(user)) return "provider";
    if (lead.customer && idOf(lead.customer) === idOf(user)) return "customer";
    const leadEmail = String(lead.customerInfo?.email || "").trim().toLowerCase();
    const userEmail = String(user.email || "").trim().toLowerCase();
    if (leadEmail && userEmail && leadEmail === userEmail) return "customer";
  }
  if (sameToken(token, lead.accessToken)) return "link";
  return null;
}

/**
 * Throw "not found" (not 401/403 — don't reveal the lead exists, and a 401
 * would log the visitor out on the site) unless the caller has one of `roles`.
 */
export function assertLeadAccess(lead, ctx, roles) {
  const role = leadRole(lead, ctx);
  if (!role || (roles && !roles.includes(role))) {
    throw new NotFoundError("Lead record not found.");
  }
  return role;
}

/** Find by _id or leadNumber, including the private link token. */
export async function findLeadForAccess(leadId, populate = []) {
  const byId = /^[a-f\d]{24}$/i.test(String(leadId || ""));
  let query = ProviderLead.findOne(byId ? { _id: leadId } : { leadNumber: leadId }).select("+accessToken");
  for (const p of populate) query = query.populate(...[].concat(p));
  return query;
}

/** Make sure an (older) lead has a link token and return it. */
export async function ensureLeadAccessToken(leadId) {
  const token = crypto.randomBytes(24).toString("base64url");
  await ProviderLead.updateOne(
    { _id: leadId, $or: [{ accessToken: null }, { accessToken: { $exists: false } }] },
    { $set: { accessToken: token } },
  );
  const doc = await ProviderLead.findById(leadId).select("+accessToken").lean();
  return doc?.accessToken || null;
}

/** Access context from an Express request. Token comes from ?t= or a header. */
export function accessContext(req) {
  return {
    user: req.user || null,
    token: req.query?.t || req.get?.("x-lead-token") || req.body?.t || null,
  };
}
