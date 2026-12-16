import jwt from "jsonwebtoken";
import config from "../config/env.js";
import { UnauthorizedError, ForbiddenError } from "../utils/apiError.js";
import User from "../models/User.js";
import { AssignOrder, SubUserDetail } from "../models/AssignOrder.js";
import mongoose from "mongoose";
import { isSessionActive, touchSession } from "../utils/loginSessions.js";

const SIGNED_OUT_MSG = "You have been signed out of this device. Please log in again.";

/** Signed out by admin: this device (sid) or everywhere (sessionsRevokedAt). */
export async function isTokenSignedOut(decoded, user) {
  if (decoded?.sid && !(await isSessionActive(decoded.sid))) return true;
  const revokedAt = user?.loginSecurity?.sessionsRevokedAt;
  return Boolean(revokedAt && decoded?.iat && decoded.iat * 1000 < new Date(revokedAt).getTime());
}

// Fast in-memory cache for authenticated user lookups (15s TTL)
// Eliminates redundant MongoDB User.findById queries across simultaneous dashboard requests
const authUserCache = new Map();
const AUTH_CACHE_TTL_MS = 15000;

export function invalidateAuthUserCache(userId) {
  if (userId) authUserCache.delete(String(userId));
}

/**
 * Middleware to verify JWT access token
 */
export const authenticate = async (req, res, next) => {
  try {
    const authHeader = req.headers.authorization;

    if (!authHeader || !authHeader.startsWith("Bearer ")) {
      throw new UnauthorizedError("Authorization token missing or malformed");
    }

    const token = authHeader.split(" ")[1];
    const secret = config.get("jwtSecret");

    if (!secret) throw new Error("JWT secret not configured");

    const decoded = jwt.verify(token, secret);
    const userIdStr = String(decoded._id);

    // Fast in-memory cache check
    let user;
    const cached = authUserCache.get(userIdStr);
    if (cached && Date.now() - cached.timestamp < AUTH_CACHE_TTL_MS) {
      user = cached.user;
    } else {
      user = await User.findById(decoded._id).lean();
      if (!user) throw new ForbiddenError("User no longer exists");
      if (authUserCache.size > 2000) {
        const oldestKey = authUserCache.keys().next().value;
        authUserCache.delete(oldestKey);
      }
      authUserCache.set(userIdStr, { user, timestamp: Date.now() });
    }

    // Block non-active users
    if (user.status === "deleted" || user.status === "deactivated") {
      authUserCache.delete(userIdStr);
      throw new ForbiddenError(`User account is ${user.status}`);
    }

    if (await isTokenSignedOut(decoded, user)) {
      throw new UnauthorizedError(SIGNED_OUT_MSG);
    }
    touchSession(decoded.sid);

    // Attach to request
    req.user = user;
    req.token = token;
    req.sessionId = decoded.sid || null;
    next();
  } catch (err) {
    if (err instanceof ForbiddenError) {
      // e.g. "User account is deactivated": say so instead of "invalid token".
      return next(err);
    }
    if (err instanceof UnauthorizedError && err.message === SIGNED_OUT_MSG) return next(err);
    next(
      err.name === "TokenExpiredError"
        ? new UnauthorizedError("Session expired, please login again")
        : new UnauthorizedError("Invalid or expired token"),
    );
  }
};

/**
 * Middleware to optionally verify JWT access token if present
 * Does not block request if token is absent or invalid
 */
export const optionalAuthenticate = async (req, res, next) => {
  try {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith("Bearer ")) {
      req.user = null;
      return next();
    }

    const token = authHeader.split(" ")[1];
    let decoded = null;
    const secret = config.get("jwtSecret");
    if (secret) {
      try {
        decoded = jwt.verify(token, secret);
      } catch {
        decoded = null;
      }
    }

    if (!decoded) {
      const altSecret = config.get("jwtIDPrivateKey");
      if (altSecret) {
        try {
          decoded = jwt.verify(token, altSecret);
        } catch {
          decoded = null;
        }
      }
    }

    if (decoded?._id) {
      const user = await User.findById(decoded._id).select("_id name email phone role status");
      if (user && user.status !== "deleted" && user.status !== "deactivated") {
        req.user = user;
        req.token = token;
      }
    }
    next();
  } catch {
    req.user = null;
    next();
  }
};

export const admin = (req, res, next) => {
  // console.log("admin", req.user.role);
  if (
    req.user.role == "admin" ||
    req.user.role == "superadmin"
    // ||
    // req.user.type == "admin" ||
    // req.user.type == "superadmin"
  ) {
    return next();
  }
  next(new ForbiddenError("Admin access required"));
};

/**
 * Middleware to verify the password reset JWT token.
 * The token must be provided via `Authorization: Bearer <token>` header.
 */
export function verifyPasswordResetToken(req, res, next) {
  try {
    const authHeader = req.headers.authorization;

    if (!authHeader || !authHeader.startsWith("Bearer ")) {
      throw new UnauthorizedError("Token missing from authorization header");
    }

    const token = authHeader.split(" ")[1];
    const secret = config.get("jwtSecret");

    if (!secret) throw new Error("JWT_PASSWORD_RESET_SECRET is not set");

    const decoded = jwt.verify(token, secret);

    // You can optionally validate token purpose/type here
    if (decoded.purpose !== "password_reset") {
      throw new UnauthorizedError("Invalid token purpose");
    }

    // Attach decoded data to request
    req.user = decoded; // e.g. { email: ..., type: "password_reset" }

    next();
  } catch (err) {
    next(new UnauthorizedError(err.message));
  }
}

export const subUser = async (req, res, next) => {
  try {
    const authHeader = req.headers.authorization;

    if (!authHeader || !authHeader.startsWith("Bearer ")) {
      throw new UnauthorizedError("Authorization token missing or malformed");
    }

    const token = authHeader.split(" ")[1];
    const secret = config.get("jwtSecret");

    if (!secret) throw new Error("JWT secret not configured");

    const decoded = jwt.verify(token, secret);

    let subUserDoc = null;
    let activeAssignment = null;

    // 1. Check if token contains SubUserDetail ID (Direct driver session or Multi-Job Flow)
    const rawSubUserId =
      decoded.subUserDetail?._id ||
      (typeof decoded.subUserDetail === "string" ? decoded.subUserDetail : null) ||
      decoded.subUserId ||
      decoded._id;

    if (rawSubUserId && mongoose.Types.ObjectId.isValid(rawSubUserId)) {
      subUserDoc = await SubUserDetail.findById(rawSubUserId);
    }

    if (subUserDoc) {
      // Driver Identity verified. Determine relevant active order:
      const targetOrderId =
        req.headers["x-order-id"] ||
        req.query.orderId ||
        req.body?.orderId ||
        req.params?.orderId;

      if (targetOrderId) {
        activeAssignment = await AssignOrder.findOne({
          subUserDetail: subUserDoc._id,
          orderId: targetOrderId,
          status: { $nin: ["cancelled"] },
        });
      }

      if (!activeAssignment) {
        activeAssignment = await AssignOrder.findOne({
          subUserDetail: subUserDoc._id,
          status: { $nin: ["cancelled"] },
        }).sort({ createdAt: -1 });
      }
    } else {
      // 2. Backward Compatibility: Token me agar purani AssignOrder ID ho
      if (decoded._id && mongoose.Types.ObjectId.isValid(decoded._id)) {
        const legacyAssignOrder = await AssignOrder.findById(
          decoded._id,
        ).populate("subUserDetail");
        if (legacyAssignOrder) {
          subUserDoc = legacyAssignOrder.subUserDetail;
          activeAssignment = legacyAssignOrder;
        }
      }
    }

    if (!subUserDoc) {
      throw new ForbiddenError("Driver/SubUser account not found");
    }

    if (subUserDoc.status === "inactive") {
      throw new ForbiddenError("Driver account is deactivated");
    }

    // 3. Attach standard properties (0% breaking change for existing controllers)
    req.user = subUserDoc;
    req.orderId = activeAssignment ? activeAssignment.orderId : (decoded.orderId || null);
    req.assignBy = decoded.assignBy || subUserDoc.operator || subUserDoc.user;
    req.assignOrderId = activeAssignment ? activeAssignment._id : (decoded._id || null);
    req.activeAssignment = activeAssignment;
    req.token = token;

    next();
  } catch (error) {
    next(error);
  }
};

export const verifyApplicationToken = async (req, res, next) => {
  try {
    const authHeader = req.headers.authorization;

    if (!authHeader || !authHeader.startsWith("Bearer ")) {
      throw new UnauthorizedError("Authorization token missing or malformed");
    }

    const token = authHeader.split(" ")[1];
    const secret = config.get("jwtIDPrivateKey");
    // console.log(`secret ${secret}`);

    if (!secret) throw new Error("JWT ID Private Key not configured");

    const decoded = jwt.verify(token, secret);
    const user = await User.findById(decoded._id);
    if (!user) throw new ForbiddenError("User no longer exists");
    req.user = user;
    next();
  } catch (error) {
    console.log(error);

    next(
      error.name === "TokenExpiredError"
        ? new UnauthorizedError("Session expired, please login again")
        : new UnauthorizedError("Invalid or expired token"),
    );
  }
};
