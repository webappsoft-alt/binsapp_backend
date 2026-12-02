import jwt from "jsonwebtoken";
import mongoose from "mongoose";
import User from "../models/User.js";
import Company from "../models/Company.js";
import Dustbin from "../models/Dustbin.js";
import JobSites from "../models/JobSites.js";

/**
 * "What changed" for update activity entries: field, before, after.
 *
 * The record is read before the handler runs and again after it finishes. Only
 * fields the user actually sent (request body keys) are compared, and internal
 * fields the system manages itself (push tokens, coordinates, security state…)
 * are never shown. An update with no visible change (e.g. the app syncing its
 * FCM token) produces no activity entry at all.
 */

/** Keys that are system-managed or secret — never compared, never shown. */
const INTERNAL_KEY =
  /^(_id|__v|id|createdAt|updatedAt|fcm.*|deviceToken|pushToken|token|accessToken|refreshToken|password|otp|code|hash|secret|loginSecurity|lastLogin|latlongs?|coordinates|type|role|status_internal|stripe.*|accountId.*|customerId|paymentMethod.*|card.*|iban|ssn|verifyCount|isVerified|verify|socketId)$/i;

const MAX_VALUE_LEN = 140;
const MAX_CHANGES = 25;

/** Which actions get a diff, and which record they change. */
const TARGETS = {
  "profile.update": { model: User, id: (ctx) => ctx.tokenUserId, selfOnly: true },
  "profile.status": { model: User, id: (ctx) => ctx.tokenUserId, selfOnly: true },
  "admin.user_update": { model: User, id: (ctx) => ctx.pathId },
  "company.update": { model: Company, id: (ctx) => ctx.pathId },
  "equipment.update": { model: Dustbin, id: (ctx) => ctx.pathId },
  "jobsite.update": { model: JobSites, id: (ctx) => ctx.pathId },
};

export const DIFF_ACTIONS = Object.keys(TARGETS);

function tokenUserId(req) {
  const h = String(req.headers?.authorization || "");
  if (!h.startsWith("Bearer ")) return null;
  // Only used to pick which record to snapshot; `authenticate` still verifies the token,
  // and nothing is logged unless the request ends up authenticated as that user.
  const decoded = jwt.decode(h.slice(7));
  return decoded?._id ? String(decoded._id) : null;
}

/** Called before the handler runs. Returns null, or { model, id, selfOnly, before: Promise }. */
export function startDiff(action, req, path) {
  const target = TARGETS[action];
  if (!target) return null;
  const id = target.id({ tokenUserId: tokenUserId(req), pathId: String(path).match(/[a-f0-9]{24}/i)?.[0] || null });
  if (!id || !mongoose.isValidObjectId(id)) return null;
  return {
    ...target,
    id,
    before: target.model.findById(id).lean().catch(() => null),
  };
}

function getPath(obj, parts) {
  let cur = obj;
  for (const p of parts) {
    if (cur == null) return undefined;
    cur = cur[p];
  }
  return cur;
}

const isObjectId = (v) => v != null && typeof v === "object" && v._bsontype === "ObjectId";
const isPlainObject = (v) =>
  v != null && typeof v === "object" && !Array.isArray(v) && !(v instanceof Date) && !isObjectId(v) && !Buffer.isBuffer(v);

/** Leaf paths of the request body (nested objects up to 3 levels), minus internal keys. */
function bodyPaths(body, prefix = [], depth = 0, out = []) {
  if (!isPlainObject(body)) return out;
  for (const [key, value] of Object.entries(body)) {
    if (INTERNAL_KEY.test(key)) continue;
    const parts = [...prefix, key];
    if (isPlainObject(value) && depth < 2) bodyPaths(value, parts, depth + 1, out);
    else out.push(parts);
  }
  return out;
}

function display(value) {
  if (value === undefined || value === null || value === "") return null;
  if (value instanceof Date) return value.toISOString().slice(0, 16).replace("T", " ");
  if (typeof value === "boolean") return value ? "Yes" : "No";
  if (Array.isArray(value)) {
    if (!value.length) return null;
    const simple = value.every((v) => v == null || ["string", "number", "boolean"].includes(typeof v));
    const s = simple ? value.join(", ") : `${value.length} item${value.length === 1 ? "" : "s"}`;
    return s.slice(0, MAX_VALUE_LEN);
  }
  if (typeof value === "object") {
    if (isObjectId(value)) return String(value);
    if (typeof value.address === "string") return value.address.slice(0, MAX_VALUE_LEN);
    return JSON.stringify(value).slice(0, MAX_VALUE_LEN);
  }
  return String(value).slice(0, MAX_VALUE_LEN);
}

const LABELS = {
  name: "Name",
  email: "Email",
  phone: "Phone number",
  image: "Profile photo",
  profileImage: "Profile photo",
  address: "Address",
  companyName: "Company name",
  zip: "ZIP code",
  zipCode: "ZIP code",
  dob: "Date of birth",
  language: "Language",
};

function labelFor(parts) {
  return parts
    .map((p) => LABELS[p] || String(p).replace(/[_-]+/g, " ").replace(/([a-z])([A-Z])/g, "$1 $2").replace(/^./, (c) => c.toUpperCase()))
    .join(" › ");
}

/**
 * Called once the response is done. Returns [{ field, label, before, after }] —
 * empty when nothing the user can see actually changed.
 */
export async function finishDiff(diff, body) {
  if (!diff) return [];
  const [before, after] = await Promise.all([diff.before, diff.model.findById(diff.id).lean().catch(() => null)]);
  if (!after) return [];
  const changes = [];
  for (const parts of bodyPaths(body)) {
    const b = getPath(before, parts);
    const a = getPath(after, parts);
    if (a === undefined) continue; // not a stored field
    if (isPlainObject(a) || isObjectId(a)) continue; // reference / sub-document
    const db = display(b);
    const da = display(a);
    if (db === da) continue;
    changes.push({ field: parts.join("."), label: labelFor(parts), before: db, after: da });
    if (changes.length >= MAX_CHANGES) break;
  }
  return changes;
}

export function describeChanges(base, changes) {
  if (!changes?.length) return base;
  const names = changes.slice(0, 3).map((c) => c.label);
  const more = changes.length > 3 ? ` +${changes.length - 3} more` : "";
  return `${base}: ${names.join(", ")}${more}`;
}
