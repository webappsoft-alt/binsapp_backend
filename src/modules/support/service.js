import {
  NotFoundError,
  UnauthorizedError,
  BadRequestError,
  ForbiddenError,
} from "../../utils/apiError.js";
import User from "../../models/User.js";
import { sendNotification } from "../../utils/notifications.js";
import Support from "../../models/Support.js";
import { generateOTP } from "../../utils/Generator.js";
import logger from "../../config/logger.js";
import mongoose from "mongoose";
import { io } from "../../socket/socket.js";
import ActivityLog from "../../models/ActivityLog.js";
import { parseReportRef, REPORTABLE_ACTIONS, SECURITY_REPORT_TTL_DAYS } from "../../utils/securityReport.js";
import { logActivity } from "../../utils/activityLogger.js";
import { emitToAdmins } from "../../utils/presence.js";

const ACCOUNT_CATEGORIES = new Set(["account", "account_security"]);

/** Bell notification + push for every admin; urgent tickets also pop up live. */
async function notifySupportAdmins({ title, description, userId, support, urgent = false, payload = {} }) {
  try {
    const admins = await User.find({ $or: [{ role: "admin" }, { type: "admin" }] })
      .select("_id fcmtoken")
      .lean();
    const metadata = {
      kind: "support_ticket",
      path: "/support",
      refId: String(support?._id || payload.ticketId || ""),
      supportId: String(support?.supportId || payload.supportId || ""),
      source: "support",
    };

    await Promise.all(admins.map(async (adminUser) => {
      const adminId = adminUser._id.toString();
      io?.to(`user_${adminId}`).emit("admin-noti", {
        success: true,
        title,
        message: description,
        type: "support",
        metadata,
      });
      await sendNotification({
        // Guest tickets have no sender account; use the recipient admin to satisfy Notification.user.
        user: userId || adminId,
        to_id: adminId,
        description,
        type: "support",
        title,
        fcmtoken: adminUser.fcmtoken || "",
        metadata,
        email: "",
        isImportant: true,
      });
    }));

    if (urgent) {
      emitToAdmins("admin:urgent", {
        title,
        message: description,
        type: "support",
        ...payload,
        ...metadata,
        at: new Date().toISOString(),
      });
    }
  } catch (err) {
    logger.warn("support.admin_notification_failed", { message: err?.message });
  }
}

const KIND_LABEL = {
  "auth.login": "sign-in",
  "auth.login_failed": "failed sign-in attempt",
  "auth.locked": "account lock (too many wrong codes)",
};
class SupportService {
  async createSupport(userId, data) {
    try {
      const { email, msg, name, phone } = data;
      const category = ACCOUNT_CATEGORIES.has(data.category) ? "account" : data.category || "general";
      const urgent = category === "account";

      const support = new Support({
        user: userId || null,
        email: email ? String(email).trim().toLowerCase() : "",
        phone: phone ? String(phone).trim() : "",
        msg: String(msg || "").trim(),
        name: String(name || "").trim(),
        supportId: "SP-" + generateOTP(10),
        category,
        priority: urgent ? "urgent" : "normal",
      });

      await support.save();

      if (urgent) {
        await notifySupportAdmins({
          title: "Urgent: account support request",
          description: `${support.name || "A user"} needs help with their account (${support.supportId}).`,
          userId,
          support,
          urgent: true,
          payload: { supportId: support.supportId, ticketId: String(support._id) },
        });
        return support;
      }

      await notifySupportAdmins({
        title: "New Support Ticket",
        description: `${support.name || "A user"} created support ticket ${support.supportId}.`,
        userId,
        support,
      });
      return support;
    } catch (error) {
      logger.error(error);
      throw error;
    }
  }

  /** Loads the sign-in a "Secure my account" link points at. Throws when the link is invalid or expired. */
  async loadReportedSignIn(ref) {
    const id = parseReportRef(ref);
    if (!id) throw new BadRequestError("This link is not valid. Please use the link from your latest alert.");
    const entry = await ActivityLog.findById(id).lean();
    if (!entry || !REPORTABLE_ACTIONS.includes(entry.action)) throw new NotFoundError("We couldn't find this sign-in.");
    if (Date.now() - new Date(entry.createdAt).getTime() > SECURITY_REPORT_TTL_DAYS * 24 * 60 * 60 * 1000) {
      throw new BadRequestError("This link has expired. Please contact support.");
    }
    return entry;
  }

  /** GET /support/security-report/:ref — what the alert was about (no account details beyond that). */
  async getSecurityReport(ref) {
    const entry = await this.loadReportedSignIn(ref);
    const existing = await Support.findOne({ "securityReport.activity": entry._id }).select("supportId createdAt").lean();
    return {
      kind: entry.action,
      label: KIND_LABEL[entry.action] || "sign-in",
      at: entry.createdAt,
      device: entry.device || "",
      location: entry.location || "",
      ip: entry.ip || "",
      reported: Boolean(existing),
      supportId: existing?.supportId || null,
    };
  }

  /** POST /support/security-report — "This wasn't me": urgent ticket + instant admin alert. */
  async createSecurityReport(ref, note, ctx = {}) {
    const entry = await this.loadReportedSignIn(ref);
    const existing = await Support.findOne({ "securityReport.activity": entry._id }).lean();
    if (existing) return { support: existing, duplicate: true };

    const user = await User.findById(entry.user).select("name email phone role type access_types company").lean();
    if (!user) throw new NotFoundError("Account not found");

    const label = KIND_LABEL[entry.action] || "sign-in";
    const when = new Date(entry.createdAt).toUTCString().replace("GMT", "UTC");
    const lines = [
      `SECURITY REPORT — the account owner says this ${label} was NOT them.`,
      `When: ${when}`,
      `Device: ${entry.device || "unknown"}`,
      `Location: ${entry.location || "unknown"}`,
      `IP: ${entry.ip || "unknown"}`,
    ];
    const cleanNote = String(note || "").trim();
    if (cleanNote) lines.push("", `Message from the user: ${cleanNote}`);

    let support;
    try {
      support = await Support.create({
        user: user._id,
        name: user.name || user.phone || "Account owner",
        email: user.email || "not-provided",
        phone: user.phone || "",
        msg: lines.join("\n"),
        supportId: "SP-" + generateOTP(10),
        category: "account_security",
        priority: "urgent",
        securityReport: {
          activity: entry._id,
          kind: entry.action,
          at: entry.createdAt,
          ip: entry.ip,
          device: entry.device,
          location: entry.location,
          reporterIp: ctx.ip,
          reporterDevice: ctx.device,
        },
      });
    } catch (error) {
      // Two clicks at once: the unique index keeps one ticket.
      if (error?.code === 11000) {
        return { support: await Support.findOne({ "securityReport.activity": entry._id }).lean(), duplicate: true };
      }
      throw error;
    }

    const who = user.name || user.phone || "A user";
    await notifySupportAdmins({
      title: "URGENT: account security report",
      description: `${who} says a ${label} on their account was not them (${entry.location || "unknown location"}, ${entry.device || "unknown device"}). Ticket ${support.supportId}.`,
      userId: user._id,
      support,
      urgent: true,
      payload: {
        supportId: support.supportId,
        ticketId: String(support._id),
        userId: String(user._id),
        userName: who,
        location: entry.location || "",
        device: entry.device || "",
        ip: entry.ip || "",
      },
    });

    logActivity({
      user,
      action: "security.report",
      category: "auth",
      description: `Reported a ${label} as not them — our team was alerted (${support.supportId})`,
      method: "POST",
      path: "/support/security-report",
      ctx,
      meta: { reportedActivity: String(entry._id), supportId: support.supportId },
    });

    logger.warn("security.report.created", { userId: String(user._id), supportId: support.supportId, activity: String(entry._id) });
    return { support, duplicate: false };
  }

  async getSupport(query, page, limit) {
    try {
      const [support, totalCount, openCount, attendedCount] = await Promise.all([
        Support.find(query)
          .sort({ _id: -1 })
          .populate("user")
          .skip((page - 1) * limit)
          .limit(limit)
          .lean(),
        Support.countDocuments(query),
        Support.countDocuments({ attended: false }),
        Support.countDocuments({ attended: true }),
      ]);
      const totalPages = Math.ceil(totalCount / limit);
      return {
        support,
        totalPages,
        totalCount,
        counts: {
          all: openCount + attendedCount,
          open: openCount,
          attended: attendedCount,
        },
      };
    } catch (error) {
      logger.error(error);
      throw error;
    }
  }

  async getSupportById(id) {
    try {
      const query = mongoose.Types.ObjectId.isValid(id)
        ? { _id: id }
        : { supportId: id };
      const support = await Support.findOne(query).populate("user").lean();
      if (!support) {
        throw new NotFoundError("Support ticket not found");
      }
      return support;
    } catch (error) {
      logger.error(error);
      throw error;
    }
  }

  async attendTheSupport(serviceId) {
    try {
      const service = await Support.findOneAndUpdate(
        { _id: serviceId },
        {
          attended: true,
          updated_at: Date.now(),
        },
        { new: true },
      ).populate("user");
      if (!service) {
        throw new NotFoundError("Service not found");
      }
      return service;
    } catch (error) {
      logger.error(error);
      throw error;
    }
  }

  async deleteSupport(serviceId) {
    try {
      const service = await Support.findOneAndDelete({ _id: serviceId });
      if (!service) {
        throw new NotFoundError("Service not found");
      }
      return service;
    } catch (error) {
      logger.error(error);
      throw error;
    }
  }
}

export default new SupportService();
