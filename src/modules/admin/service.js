import mongoose from "mongoose";
import Dustbin from "../../models/Dustbin.js";
import User from "../../models/User.js";
import {
  hydrateUsersEquipmentCounts,
  PENDING_EQUIPMENT_MATCH,
} from "../../utils/equipmentCounts.js";
import { invalidateAuthUserCache } from "../../middlewares/auth.js";
import Order from "../../models/Order.js";
import logger from "../../config/logger.js";
import Support from "../../models/Support.js";
import {
  BadRequestError,
  NotFoundError,
  ConflictError,
} from "../../utils/apiError.js";
import bcrypt from "bcrypt";
import AdminManualReviewRequests from "../../models/AdminManualReviewRequests.js";
import {
  assertLoginNotLocked,
  recordFailedLogin,
  recordSuccessfulLogin,
  LoginLockedError,
} from "../../utils/loginSecurity.js";

/** Legacy hash of "123456" — only used until ADMIN_PASSWORD_HASH is set. */
const LEGACY_ADMIN_PASSWORD_HASH = "$2a$12$52p0Q2jiVrBK6DYGlQOa/.yM2RncNdU2xfHl4KRHoPU1Zu3EhiJnO";
let warnedLegacyAdminHash = false;
function getAdminPasswordHash() {
  const fromEnv = String(process.env.ADMIN_PASSWORD_HASH || "").trim();
  if (/^\$2[aby]\$\d{2}\$/.test(fromEnv)) return fromEnv;
  if (!warnedLegacyAdminHash) {
    warnedLegacyAdminHash = true;
    logger.warn("ADMIN_PASSWORD_HASH is not set — admin login still uses the default password. Set it in .env.");
  }
  return LEGACY_ADMIN_PASSWORD_HASH;
}
// import { sendNotification } from "../../utils/notifications.js";
import { sendAdminEmailToUser } from "../../utils/emailservice.js";
import {
  serviceRejectedTemplate,
  serviceApprovedTemplate,
} from "../../utils/emailTemplate.js";
import { sendNotification } from "../../utils/notifications.js";
import { io } from "../../socket/socket.js";
import {
  generateAccessToken,
  generateRefreshToken,
  generateOTP,
} from "../../utils/Generator.js";
import moment from "moment";
import { Worker } from "worker_threads";
import jobQueue from "../../utils/jobQueue.js";
import path from "path";
import { fileURLToPath } from "url";
import JunkRemoval from "../../models/JunkRemoval.js";
import { hydrateOperatorsJunkEligibility } from "../../utils/junkEligibility.js";
import TreeRemoval from "../../models/TreeRemoval.js";
import Company from "../../models/Company.js";
import JobSite from "../../models/JobSites.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
class adminService {
  constructor() {
    this.worker = null;
    this.initQueueProcessor();
    this.initWorker();
  }

  initWorker() {
    // Resolve absolute path to the worker processor
    const workerPath = path.resolve(
      process.cwd(),
      "./src/utils/notificationProcessor.js",
    );
    this.worker = new Worker(workerPath);

    this.worker.on("error", (err) => {
      logger.error("Notification Worker Error:", err);
      // Restart worker on crash
      setTimeout(() => this.initWorker(), 1000);
    });
  }

  initQueueProcessor() {
    // We only attach this listener once
    jobQueue.processJobs(async (job) => {
      return new Promise((resolve, reject) => {
        if (!this.worker) return reject(new Error("Worker not initialized"));

        const messageHandler = (res) => {
          this.worker.off("error", errorHandler);
          resolve(res);
        };
        const errorHandler = (err) => {
          this.worker.off("message", messageHandler);
          reject(err);
        };
        this.worker.once("message", messageHandler);
        this.worker.once("error", errorHandler);
        this.worker.postMessage(job);
      });
    });
  }

  /**
   * Admin panel sign-in. The single admin's password comes from ADMIN_PASSWORD_HASH
   * (bcrypt). Same brute-force rules as customer login: 3 wrong passwords lock the
   * account for 5 minutes, and every sign-in / wrong attempt is alerted by SMS + email.
   */
  async adminLogin(email, password, ctx = null) {
    try {
      const user = await User.findOne({
        email: String(email || "").trim().toLowerCase(),
        role: "admin",
      });
      // Same answer for unknown email and wrong password, so the admin email can't be probed.
      if (!user) {
        throw new BadRequestError("Invalid email or password");
      }
      assertLoginNotLocked(user);

      const context = ctx || { ip: "unknown", location: "Unknown location", device: "Unknown device" };
      const isPasswordValid = await bcrypt.compare(String(password || ""), getAdminPasswordHash());
      if (!isPasswordValid) {
        const state = await recordFailedLogin(user, context, { credential: "password", path: "/admin/login" });
        if (state.locked) throw new LoginLockedError(state.retryAfterSec, state.lockedUntil);
        throw new BadRequestError(
          `Invalid email or password. ${state.attemptsRemaining} attempt${state.attemptsRemaining === 1 ? "" : "s"} left before a 5-minute lock.`,
        );
      }
      await recordSuccessfulLogin(user, context, {
        description: "Signed in to the admin panel",
        path: "/admin/login",
      });
      const payload = {
        _id: user._id,
        role: user.role,
        // type: user.type,
      };
      const accessToken = generateAccessToken(payload);
      const refreshToken = generateRefreshToken(payload);
      return { user, accessToken, refreshToken };
    } catch (error) {
      if (!(error instanceof LoginLockedError) && !(error instanceof BadRequestError)) {
        logger.error("method adminLogin in adminService failed", error);
      }
      throw error;
    }
  }
  async getAllUsers(query, { page, limit }) {
    try {
      const users = await User.find(query)
        .populate(["company", "junkRemoval", "treeRemoval"])
        .sort({ createdAt: -1 })
        .skip((page - 1) * limit)
        .limit(limit);
      const eligibilityUsers = await hydrateOperatorsJunkEligibility(users);
      const hydratedUsers = await hydrateUsersEquipmentCounts(eligibilityUsers);
      const totalUsers = await User.countDocuments(query);
      const pagination = {
        page,
        limit,
        totalUsers,
        totalPages: Math.ceil(totalUsers / limit),
      };
      return { users: hydratedUsers, pagination };
    } catch (error) {
      logger.error("method getAllUsers in adminService failed", error);
      throw error;
    }
  }
  async getUserById(userId) {
    try {
      const user = await User.findById(userId).populate(["company", "junkRemoval", "treeRemoval"]);
      if (!user) return null;

      const [eligibleUser] = await hydrateOperatorsJunkEligibility([user]);
      const [hydratedUser] = await hydrateUsersEquipmentCounts([eligibleUser]);
      return hydratedUser;
    } catch (error) {
      logger.error("method getUserById in adminService failed", error);
      throw error;
    }
  }
  async adminDashboard() {
    try {
      const totalUsers = await User.countDocuments({
        $or: [{ role: "rentee" }, { type: "rentee" }],
        status: { $ne: "deleted" },
      });

      // Get users registered yesterday
      const today = new Date();
      const yesterday = new Date(today);
      yesterday.setDate(today.getDate() - 1);
      const startMonth = moment().startOf("month");
      const startDate = moment().startOf("year");
      const todayEnd = moment().endOf("day");

      const totalRenterUsers = await User.countDocuments({
        $or: [{ role: "renter" }, { type: "renter" }],
        status: { $ne: "deleted" },
      });

      const totalDustbins = await Dustbin.countDocuments({
        status: "active",
        verify: true,
        rejected: false,
      });
      const totalQuantityResult = await Dustbin.aggregate([
        {
          $match: {
            verify: true,
            status: "active",
            rejected: false,
          },
        },
        {
          $group: {
            _id: null,
            totalQuantity: {
              $sum: {
                $cond: [
                  {
                    $or: [
                      { $eq: ["$quantity", null] }, // null or missing
                      { $eq: ["$quantity", 0] }, // zero
                    ],
                  },
                  1, // replace with minimum 1
                  "$quantity", // otherwise use actual value
                ],
              },
            },
          },
        },
      ]);

      const totalQuantity =
        totalQuantityResult.length > 0
          ? totalQuantityResult[0].totalQuantity
          : 0;

      const totalOrder = await Order.find({ status: "completed" })
        .select("price amount status createdAt")
        .lean();

      const thismothOrder = await Order.find({
        createdAt: { $gte: startMonth, $lte: todayEnd },
        status: "completed",
      })
        .select("status createdAt price amount")
        .lean();

      const dates = [];
      for (let i = 11; i >= 0; i--) {
        dates.push(moment().subtract(i, "months").startOf("month").toISOString());
      }

      const graphStartDate = moment().subtract(11, "months").startOf("month").toDate();
      const orders = await Order.find({
        createdAt: { $gte: graphStartDate, $lte: todayEnd },
        status: "completed",
      })
        .select("status createdAt price amount")
        .lean();

      // Initialize the graph array
      let graph = dates.map((date) => ({ x: date, y: 0, price: 0 }));

      // Increment the y value for the correct date ranges
      orders.forEach((order) => {
        const index = this.findDateIndex(order.createdAt, dates);
        if (index !== -1 && index < graph.length) {
          graph[index].y += 1;
          graph[index].price = Math.round(
            Number(graph[index].price) + Number(order?.price || order?.amount || 0)
          );
        }
      });

      let newGraph = graph.map((obj) => {
        return {
          ["x"]: moment(obj.x).format("MMM"),
          ["y"]: obj.y,
          price: obj.price,
        };
      });
      return {
        success: true,
        graph: newGraph,
        rentee: totalUsers,
        renter: totalRenterUsers,
        dustbins: totalDustbins,
        completeorder: totalOrder.length,
        totalSales: totalOrder.reduce((a, b) => a + b.price, 0),
        thismothOrder: thismothOrder.length,
        thismothSales: thismothOrder.reduce((a, b) => a + b.price, 0),
        totalBinQuantity: totalQuantity,
      };
    } catch (error) {
      logger.error("method adminDashboard in adminService failed", error);
      throw error;
    }
  }
  async adminDeleteUser(userId) {
    try {
      const user = await User.findById(userId);

      if (!user) {
        throw new NotFoundError("The User with the given ID was not found.");
      }

      if (user.status === "deleted") return user;

      // Same as a self-delete from the mobile app (users/service.js deleteUser):
      // the account stays in the system under "Deleted", can't be recovered, and the
      // phone/email are released so signing up again creates a brand-new account.
      const randomSuffix = generateOTP(10, { numeric: true, alphabet: true });
      if (user.email && !/deleted/i.test(user.email)) {
        user.email = `${user.email}deleted${randomSuffix}`;
      }
      if (user.phone && !/deleted/i.test(user.phone)) {
        user.phone = `${user.phone}deleted${randomSuffix}`;
      }
      user.status = "deleted";
      await user.save({ validateBeforeSave: false });
      await Dustbin.updateMany({ user: userId }, { status: "deactive" });
      invalidateAuthUserCache(String(user._id));
      return user;
    } catch (error) {
      logger.error("method adminDeleteUser in adminService failed", error);
      throw error;
    }
  }
  async adminUpdateUser(pathId, data) {
    // console.log("data", data);
    try {
      const current = await User.findById(pathId).select("status").lean();
      if (!current) {
        throw new NotFoundError("The User with the given ID was not found.");
      }
      // Deleted accounts are final — no edits, no recovery.
      if (current.status === "deleted") {
        throw new BadRequestError("This account was deleted and can't be changed or recovered.");
      }
      // "Delete" sent through the edit route → run the real delete.
      if (data?.status === "deleted") {
        return this.adminDeleteUser(pathId);
      }

      const updates = { ...data };

      // Cast radius to Number if provided
      if (updates.radius !== undefined) {
        updates.radius = Number(updates.radius);
      }

      // Build location coordinates from lat/lng if provided
      if (updates.lat !== undefined || updates.lng !== undefined) {
        const existingUser = await User.findById(pathId).lean();
        const currentCoords = existingUser?.location?.coordinates || [0, 0];
        updates.location = {
          type: "Point",
          coordinates: [
            updates.lng !== undefined ? Number(updates.lng) : currentCoords[0],
            updates.lat !== undefined ? Number(updates.lat) : currentCoords[1],
          ],
        };
      }

      // Direct atomic update — bypasses model instance issues entirely
      // .lean() returns raw MongoDB doc, bypassing Mongoose schema hydration
      console.log("Final $set payload:", JSON.stringify(updates, null, 2));
      const user = await User.findByIdAndUpdate(
        pathId,
        { $set: updates },
        { new: true, runValidators: false },
      ).lean();

      if (!user) {
        throw new NotFoundError("The User with the given ID was not found.");
      }

      console.log("User updated in DB. Radius:", user.radius);

      // Sync Dustbin radius
      if (data.radius !== undefined) {
        const result = await Dustbin.updateMany(
          { user: user._id },
          { radius: Number(data.radius) },
        );
        console.log(
          `Dustbin radius synced to ${data.radius} for user ${pathId}. Matched: ${result.matchedCount}, Modified: ${result.modifiedCount}`,
        );
      }

      return user;
    } catch (error) {
      logger.error("method adminUpdateUser in adminService failed", error);
      throw error;
    }
  }
  async adminSendEmail(query, subject, html, isTemplate) {
    try {
      const userslist = await User.find(query).select("email").lean();
      userslist.forEach(async (user) => {
        await sendAdminEmailToUser(
          user.email,
          subject,
          Boolean(isTemplate),
          html,
        );
      });
      return true;
    } catch (error) {
      logger.error("method adminSendEmail in adminService failed", error);
      throw error;
    }
  }
  findDateIndex(createdAt, dates) {
    const m = moment(createdAt);
    return dates.findIndex((d) => m.isSame(d, "month") && m.isSame(d, "year"));
  }
  async sendNotifications(userId, data, query, supportId) {
    try {
      // console.log("method sendNotifications in adminService called", data);
      const { title, description } = data;
      let supportTicketId = "";
      let targetSupport = null;
      if (supportId) {
        targetSupport = await Support.findOne({ _id: supportId });
        if (!targetSupport) throw new NotFoundError("Support not found");

        targetSupport.history = [
          { title, description, createdAt: Date.now() },
          ...targetSupport.history,
        ];

        supportTicketId = "Ticket#" + targetSupport.supportId;
        await targetSupport.save();
      }
      const userslist = await User.find(query).select("fcmtoken email").lean();
      const newusers = userslist.map((item) => ({
        _id: item._id.toString(),
        fcmtoken: item.fcmtoken,
        email: item.email,
      }));
      if (
        targetSupport?.email &&
        !newusers.some((u) => u.email?.toLowerCase() === targetSupport.email.toLowerCase())
      ) {
        newusers.push({
          _id: targetSupport.user ? targetSupport.user.toString() : "guest",
          fcmtoken: "",
          email: targetSupport.email,
        });
      }
      const jobdata = {
        userslist: newusers,
        title: title + " " + supportTicketId,
        description,
        userId: userId.toString(),
      };
      jobQueue.addJob({ data: jobdata });
    } catch (error) {
      logger.error("method sendNotifications in adminService failed", error);
      throw error;
    }
  }
  async getDashBoardUsersStats(type, startDate, endDate) {
    try {
      const baseConditions = [];
      if (type && type !== "all") {
        baseConditions.push({ $or: [{ role: type }, { type: type }] });
      } else {
        baseConditions.push({
          $or: [
            { role: { $nin: ["temp", "admin"] } },
            { type: { $nin: ["temp", "admin"] } },
          ],
        });
      }

      const pendingOwnerConditions = [...baseConditions];

      if (startDate && endDate) {
        baseConditions.push({
          createdAt: {
            $gte: new Date(startDate),
            $lte: new Date(endDate),
          },
        });
      }

      const buildQuery = (extraConditions = []) => {
        const combined = [...baseConditions, ...extraConditions];
        return combined.length > 1 ? { $and: combined } : combined[0] || {};
      };

      const pendingOwnerQueryConditions = [
        ...pendingOwnerConditions,
        { status: { $ne: "deleted" } },
      ];
      const pendingOwnerQuery =
        pendingOwnerQueryConditions.length > 1
          ? { $and: pendingOwnerQueryConditions }
          : pendingOwnerQueryConditions[0];
      const pendingOwnerIds =
        type === "renter" || type === "all"
          ? await User.distinct("_id", pendingOwnerQuery)
          : [];

      const [
        all,
        active,
        inactive,
        deleted,
        insured,
        not_insured,
        stripe,
        pendingDustbins,
        pendingPortas,
      ] = await Promise.all([
        User.countDocuments(buildQuery()),
        User.countDocuments(
          buildQuery([{ status: { $nin: ["deactivated", "deleted"] } }])
        ),
        User.countDocuments(buildQuery([{ status: { $in: ["deactivated"] } }])),
        User.countDocuments(buildQuery([{ status: { $in: ["deleted"] } }])),
        User.countDocuments(
          buildQuery([
            { status: { $ne: "deleted" } },
            {
              $or: [
                { isInsured: true },
                { insuranceFile: { $exists: true, $nin: [null, ""] } },
              ],
            },
          ])
        ),
        User.countDocuments(
          buildQuery([
            { status: { $ne: "deleted" } },
            { isInsured: { $ne: true } },
            {
              $or: [
                { insuranceFile: { $exists: false } },
                { insuranceFile: null },
                { insuranceFile: "" },
              ],
            },
          ])
        ),
        User.countDocuments(
          buildQuery([
            { status: { $ne: "deleted" } },
            { accountId: { $exists: true, $nin: [null, ""] } },
            { accountId_verified: true },
          ])
        ),
        type === "renter" || type === "all"
          ? Dustbin.countDocuments({
              ...PENDING_EQUIPMENT_MATCH,
              user: { $in: pendingOwnerIds },
              $or: [{ portaPotty: null }, { portaPotty: { $exists: false } }],
            })
          : Promise.resolve(0),
        type === "renter" || type === "all"
          ? Dustbin.countDocuments({
              ...PENDING_EQUIPMENT_MATCH,
              user: { $in: pendingOwnerIds },
              portaPotty: { $ne: null },
            })
          : Promise.resolve(0),
      ]);

      const totalPendingEquipment = (Number(pendingDustbins) || 0) + (Number(pendingPortas) || 0);

      return {
        all,
        active,
        inactive,
        deleted,
        insured,
        not_insured,
        stripe,
        pendingDustbins,
        pendingPortas,
        pendingBins: totalPendingEquipment,
        pendingEquipment: totalPendingEquipment,
      };
    } catch (error) {
      logger.error(
        "method getDashBoardUsersStats in adminService failed",
        error,
      );
      throw error;
    }
  }
  getDateRange(filter, customStart, customEnd) {
    try {
      let start = moment().startOf("day");
      let end = moment().endOf("day");
      let groupBy = "%Y-%m-%d"; // Default group by day

      switch (filter) {
        case "today":
          start = moment().startOf("day");
          groupBy = "%H:00"; // Aaj ke liye Ghanto (Hours) ka graph
          break;
        case "yesterday":
          start = moment().subtract(1, "days").startOf("day");
          end = moment().subtract(1, "days").endOf("day");
          groupBy = "%H:00";
          break;
        case "lastWeek":
          start = moment().subtract(7, "days").startOf("day");
          break;
        case "monthly":
          start = moment().subtract(1, "month").startOf("day");
          break;
        case "yearly":
          start = moment().subtract(1, "year").startOf("day");
          groupBy = "%Y-%m"; // Mahino (Months) ka graph
          break;
        case "custom":
          start = moment(customStart).startOf("day");
          end = moment(customEnd).endOf("day");
          break;
        case "all":
          start = moment("2020-01-01"); // Base date
          break;
      }
      return { start, end, groupBy };
    } catch (error) {
      logger.error("method getDateRange in adminService failed", error);
      throw error;
    }
  }
  async getDashBoardUsersGraphData({ startDate, endDate }) {
    try {
      // 1. Get ranges and grouping format
      const { start, end, groupBy } = this.getDateRange(
        "custom",
        startDate,
        endDate,
      );

      // 2. Build Match Query
      // 1. Match Query (Sirf Date filter rahay ga)
      const matchQuery = {
        createdAt: { $gte: start.toDate(), $lte: end.toDate() },
      };

      // 2. Aggregation Pipeline
      const stats = await User.aggregate([
        { $match: matchQuery },
        {
          $group: {
            _id: {
              $dateToString: { format: groupBy, date: "$createdAt" },
            },
            // Yeh total count hai (excluding temp/admin agar aap chaho to group mein handle karo)
            all: {
              $sum: {
                $cond: [
                  { $not: [{ $in: ["$role", ["temp", "admin"]] }] },
                  1,
                  0,
                ],
              },
            },

            // Counting Renters specifically
            renter: {
              $sum: {
                $cond: [
                  {
                    $or: [
                      { $eq: ["$role", "renter"] },
                      { $eq: ["$type", "renter"] },
                    ],
                  },
                  1,
                  0,
                ],
              },
            },

            // Counting Rentees specifically
            rentee: {
              $sum: {
                $cond: [
                  {
                    $or: [
                      { $eq: ["$role", "rentee"] },
                      { $eq: ["$type", "rentee"] },
                    ],
                  },
                  1,
                  0,
                ],
              },
            },
          },
        },
        { $sort: { _id: 1 } }, // Date wise sorting
        {
          $project: {
            _id: 0,
            label: "$_id",
            all: 1,
            renter: 1,
            rentee: 1,
          },
        },
      ]);

      return stats;
    } catch (error) {
      logger.error(
        "method getDashBoardUsersGraphData in adminService failed",
        error,
      );
      throw error;
    }
  }
  async getDashBoardDumpstersGraphData({ startDate, endDate }) {
    try {
      const { start, end, groupBy } = this.getDateRange(
        "custom",
        startDate,
        endDate,
      );

      // 1. Build Match Query (Sirf Date par filter karein taake saara status aye)
      const matchQuery = {
        createdAt: { $gte: start.toDate(), $lte: end.toDate() },
      };

      // 2. Aggregation Pipeline
      const stats = await Dustbin.aggregate([
        { $match: matchQuery },
        {
          $group: {
            _id: {
              $dateToString: { format: groupBy, date: "$createdAt" },
            },
            total: { $sum: 1 },
            active: {
              $sum: {
                $cond: [
                  {
                    $and: [
                      { $eq: ["$status", "active"] },
                      { $eq: ["$verify", true] },
                      { $eq: ["$rejected", false] },
                    ],
                  },
                  1,
                  0,
                ],
              },
            },
            deactive: {
              // Schema mein 'deactive' hai, 'inactive' nahi
              $sum: {
                $cond: [
                  {
                    $and: [
                      { $eq: ["$status", "deactive"] },
                      { $eq: ["$verify", true] },
                      { $eq: ["$rejected", false] },
                    ],
                  },
                  1,
                  0,
                ],
              },
            },
            unverified: {
              $sum: { $cond: [{ $eq: ["$verify", false] }, 1, 0] },
            },
          },
        },
        { $sort: { _id: 1 } },
        {
          $project: {
            _id: 0,
            label: "$_id",
            total: "$total",
            active: "$active",
            deactive: "$deactive",
            unverified: "$unverified",
          },
        },
      ]);

      return stats;
    } catch (error) {
      logger.error("method getDashBoardDumpstersGraphData failed", error);
      throw error;
    }
  }
  async sendPushNotificationViaFCM(payload) {
    try {
      const { fcmToken, title, description } = payload;
      if (!fcmToken) {
        throw new Error("FCM token is required");
      }
      await sendNotification({
        fcmtoken: fcmToken,
        title,
        description,
        noti: false,
      });
      return {
        success: true,
        message: "Notification sent successfully",
      };
    } catch (error) {
      logger.error(
        "method sendPushNotificationViaFCM in adminService failed",
        error,
      );
      throw error;
    }
  }
  /**
   * Private shared helper — updates a service application status and sends
   * the appropriate approval / rejection email to the applicant.
   *
   * @param {import('mongoose').Model} Model  - The Mongoose model to update (JunkRemoval | TreeRemoval).
   * @param {string} modelName                - Human-readable label used in logs and email copy, e.g. "Junk Removal".
   * @param {string} id                       - Document _id to update.
   * @param {string} status                   - New status: "approved" | "rejected".
   * @param {string} notes                    - Admin notes / rejection reason.
   * @returns {Promise<object>}               - The updated, populated document.
   */
  async _updateServiceStatus(
    Model,
    modelName,
    id,
    data,
    {
      ownerPath = "userId",
      reasonPersistField = "notes",
      displayName = modelName,
      syncUserStatusField = null,
      notificationType = "user",
      /** When approving, set User.access_types to this value (e.g. "company"). */
      accessTypesOnApprove = null,
    } = {},
  ) {
    const { status } = data || {};

    // The admin panel may send the rejection reason as `reason` or `notes`;
    // accept either and persist on the model. Mandatory when rejecting.
    const reason = String(data?.reason ?? data?.notes ?? "").trim();
    if (status === "rejected" && !reason) {
      throw new BadRequestError("A rejection reason is required.");
    }

    const updatePayload = { ...data };
    delete updatePayload.reason;
    if (reasonPersistField !== "notes") {
      delete updatePayload.notes;
    }
    if (reason) {
      updatePayload[reasonPersistField] = reason;
    }

    const record = await Model.findByIdAndUpdate(id, updatePayload, {
      new: true,
    })
      .populate(ownerPath)
      .lean();

    if (!record) throw new NotFoundError(`${modelName} not found`);

    const owner = record[ownerPath];
    if (!owner || !owner._id) {
      throw new NotFoundError(`${modelName} applicant not found`);
    }

    const { _id: userId, name, email, fcmtoken } = owner;
    const label = displayName || modelName;
    const labelLower = label.toLowerCase();

    const userUpdate = {};
    if (syncUserStatusField && status) {
      userUpdate[syncUserStatusField] = status;
    }
    if (status === "approved" && accessTypesOnApprove) {
      userUpdate.access_types = accessTypesOnApprove;
      userUpdate.company = record._id;
    }

    if (Object.keys(userUpdate).length) {
      await User.findByIdAndUpdate(userId, userUpdate);
      invalidateAuthUserCache(String(userId));
    }

    if (notificationType === "company" && status && io) {
      try {
        io.to(`user_${userId.toString()}`).emit("company-status-update", {
          companyId: record._id.toString(),
          status,
        });
      } catch (emitErr) {
        logger.error("Failed to emit commercial company status update", emitErr);
      }
    }

    let notificationPayload;
    if (status === "rejected") {
      notificationPayload = {
        user: userId,
        to_id: userId,
        type: notificationType,
        title: `${label} Application Rejected`,
        description: `Your ${labelLower} application was rejected. Reason: ${reason}`,
        email,
        fcmtoken,
        customEmailTemplate: true,
        html: serviceRejectedTemplate(name, reason, label),
      };
    } else if (status === "approved") {
      notificationPayload = {
        user: userId,
        to_id: userId,
        type: notificationType,
        title: `${label} Application Approved`,
        description: `Your ${labelLower} application has been approved. You can continue in the app.`,
        email,
        fcmtoken,
        customEmailTemplate: true,
        html: serviceApprovedTemplate(name, label),
      };
    }

    if (notificationPayload) {
      setImmediate(() => {
        void sendNotification(notificationPayload).catch((error) => {
          logger.error(
            `Failed to send ${labelLower} application ${status} notification`,
            error,
          );
        });
      });
    }

    return record;
  }

  async adminUpdateJunkRemovalStatus(id, data) {
    try {
      return await this._updateServiceStatus(
        JunkRemoval,
        "Junk Removal",
        id,
        data,
      );
    } catch (error) {
      logger.error(
        "method adminUpdateJunkRemovalStatus in adminService failed",
        error,
      );
      throw error;
    }
  }

  async adminUpdateTreeRemovalStatus(id, data) {
    try {
      return await this._updateServiceStatus(
        TreeRemoval,
        "Tree Removal",
        id,
        data,
      );
    } catch (error) {
      logger.error(
        "method adminUpdateTreeRemovalStatus in adminService failed",
        error,
      );
      throw error;
    }
  }
  /**
   * Generic hard-delete for a service-application record (Junk / Tree Removal).
   * Also clears the back-reference on the owning user so they can re-apply
   * cleanly from the app.
   *
   * @param {import('mongoose').Model} Model  - Mongoose model (JunkRemoval | TreeRemoval).
   * @param {string} modelName                - Human-readable label for errors, e.g. "Junk Removal".
   * @param {string} userRefField             - User field holding the ref ("junkRemoval" | "treeRemoval" | "company").
   * @param {string} id                       - Document _id to delete.
   * @param {{ ownerField?: string, extraUserSet?: Object, beforeDelete?: (record) => Promise<void> }} [options]
   * @returns {Promise<{_id: string, deleted: true}>}
   */
  async _deleteServiceRequest(
    Model,
    modelName,
    userRefField,
    id,
    { ownerField = "userId", extraUserSet = {}, beforeDelete } = {},
  ) {
    const record = await Model.findById(id);
    if (!record) throw new NotFoundError(`${modelName} not found`);

    if (beforeDelete) {
      await beforeDelete(record);
    }

    await Model.findByIdAndDelete(id);

    const ownerId = record[ownerField];
    // Clean up the owning user's back-reference so the app doesn't point at a
    // now-deleted record and the user can submit a fresh application.
    if (ownerId) {
      await User.updateOne(
        { _id: ownerId, [userRefField]: record._id },
        { $set: { [userRefField]: null, ...extraUserSet } },
      );
      await User.updateOne(
        { _id: ownerId, access_types: userRefField },
        { $set: { access_types: null } },
      );
    }

    return { _id: String(id), deleted: true };
  }

  async adminDeleteJunkRemoval(id) {
    try {
      return await this._deleteServiceRequest(
        JunkRemoval,
        "Junk Removal",
        "junkRemoval",
        id,
      );
    } catch (error) {
      logger.error(
        "method adminDeleteJunkRemoval in adminService failed",
        error,
      );
      throw error;
    }
  }

  async adminDeleteTreeRemoval(id) {
    try {
      return await this._deleteServiceRequest(
        TreeRemoval,
        "Tree Removal",
        "treeRemoval",
        id,
      );
    } catch (error) {
      logger.error(
        "method adminDeleteTreeRemoval in adminService failed",
        error,
      );
      throw error;
    }
  }

  async adminDeleteCompany(id) {
    try {
      return await this._deleteServiceRequest(
        Company,
        "Company",
        "company",
        id,
        {
          ownerField: "user",
          extraUserSet: { compnay_status: "pending" },
          beforeDelete: async (record) => {
            await JobSite.deleteMany({ company: record._id });
          },
        },
      );
    } catch (error) {
      logger.error("method adminDeleteCompany in adminService failed", error);
      throw error;
    }
  }

  async adminUpdateCompanyStatus(id, data) {
    try {
      return await this._updateServiceStatus(Company, "Company", id, data, {
        ownerPath: "user",
        reasonPersistField: "reason",
        displayName: "Commercial Builder",
        syncUserStatusField: "compnay_status",
        notificationType: "company",
        accessTypesOnApprove: "company",
      });
    } catch (error) {
      logger.error(
        "method adminUpdateCompanyStatus in adminService failed",
        error,
      );
      throw error;
    }
  }

  async getAllJunkRemoval(query, { page, limit }) {
    try {
      page = parseInt(page) || 1;
      limit = parseInt(limit) || 10;
      const junkRemoval = await JunkRemoval.find(query)
        .populate("userId")
        .sort({ createdAt: -1 })
        .skip((page - 1) * limit)
        .limit(limit)
        .lean();
      const currentPageSize = junkRemoval.length;
      const total = await JunkRemoval.countDocuments(query);
      const statsArray = await JunkRemoval.aggregate([
        {
          $group: {
            _id: null,
            total: { $sum: 1 },
            pending: {
              $sum: { $cond: [{ $eq: ["$status", "pending"] }, 1, 0] },
            },
            approved: {
              $sum: { $cond: [{ $eq: ["$status", "approved"] }, 1, 0] },
            },
            rejected: {
              $sum: { $cond: [{ $eq: ["$status", "rejected"] }, 1, 0] },
            },
          },
        },
      ]);

      const junkStats = statsArray[0] || {
        total: 0,
        pending: 0,
        approved: 0,
        rejected: 0,
      };
      const totalPages = Math.ceil(total / limit);
      return {
        junkRemoval,
        total,
        page,
        limit,
        currentPageSize,
        totalPages,
        stats: junkStats,
      };
    } catch (error) {
      logger.error("method getAllJunkRemoval in adminService failed", error);
      throw error;
    }
  }
  async getAllTreeRemoval(query, { page, limit }) {
    try {
      page = parseInt(page) || 1;
      limit = parseInt(limit) || 10;
      const treeRemoval = await TreeRemoval.find(query)
        .populate("userId")
        .sort({ createdAt: -1 })
        .skip((page - 1) * limit)
        .limit(limit)
        .lean();
      const currentPageSize = treeRemoval.length;
      const total = await TreeRemoval.countDocuments(query);
      const totalPages = Math.ceil(total / limit);
      const statsArray = await TreeRemoval.aggregate([
        {
          $group: {
            _id: null,
            total: { $sum: 1 },
            pending: {
              $sum: { $cond: [{ $eq: ["$status", "pending"] }, 1, 0] },
            },
            approved: {
              $sum: { $cond: [{ $eq: ["$status", "approved"] }, 1, 0] },
            },
            rejected: {
              $sum: { $cond: [{ $eq: ["$status", "rejected"] }, 1, 0] },
            },
          },
        },
      ]);

      const treeStats = statsArray[0] || {
        total: 0,
        pending: 0,
        approved: 0,
        rejected: 0,
      };

      return {
        treeRemoval,
        total,
        page,
        limit,
        currentPageSize,
        totalPages,
        stats: treeStats,
      };
    } catch (error) {
      logger.error("method getAllTreeRemoval in adminService failed", error);
      throw error;
    }
  }
  async getAdminManualReviewRequests(query, { page, limit }) {
    try {
      page = parseInt(page) || 1;
      limit = parseInt(limit) || 10;
      const [adminManualReviewRequests, total, stats] = await Promise.all([
        AdminManualReviewRequests.find(query)
          .populate("userId")
          .sort({ createdAt: -1 })
          .skip((page - 1) * limit)
          .limit(limit)
          .lean(),
        AdminManualReviewRequests.countDocuments(query),
        AdminManualReviewRequests.aggregate([
          {
            $group: {
              _id: "$service_type",
              total: { $sum: 1 },
              pending: {
                $sum: { $cond: [{ $eq: ["$status", "pending"] }, 1, 0] },
              },
              accepted: {
                $sum: { $cond: [{ $eq: ["$status", "accepted"] }, 1, 0] },
              },
              rejected: {
                $sum: { $cond: [{ $eq: ["$status", "cancelled"] }, 1, 0] },
              },
              deleted: {
                $sum: { $cond: [{ $eq: ["$status", "deleted"] }, 1, 0] },
              },
              userAcceptedPending: {
                $sum: {
                  $cond: [{ $eq: ["$userAcceptedStatus", "pending"] }, 1, 0],
                },
              },
              userAcceptedAccepted: {
                $sum: {
                  $cond: [{ $eq: ["$userAcceptedStatus", "accepted"] }, 1, 0],
                },
              },
              userAcceptedRejected: {
                $sum: {
                  $cond: [{ $eq: ["$userAcceptedStatus", "rejected"] }, 1, 0],
                },
              },
              userAcceptedCancelled: {
                $sum: {
                  $cond: [{ $eq: ["$userAcceptedStatus", "cancelled"] }, 1, 0],
                },
              },
            },
          },
          {
            $project: {
              _id: 0,
              service_type: "$_id",
              total: 1,
              pending: 1,
              accepted: 1,
              rejected: 1,
              deleted: 1,
              userAcceptedStatusCount: {
                pending: "$userAcceptedPending",
                accepted: "$userAcceptedAccepted",
                rejected: "$userAcceptedRejected",
                cancelled: "$userAcceptedCancelled",
              },
            },
          },
        ]),
      ]);
      const currentPageSize = adminManualReviewRequests.length;

      const totalPages = Math.ceil(total / limit);
      return {
        adminManualReviewRequests,
        total,
        page,
        limit,
        currentPageSize,
        totalPages,
        stats,
      };
    } catch (error) {
      logger.error(
        "method getAdminManualReviewRequests in adminService failed",
        error,
      );
      throw error;
    }
  }
  async getAdminManualReviewRequestById(id) {
    try {
      const request = await AdminManualReviewRequests.findById(id)
        .populate("userId")
        .populate("RealOrderNumber")
        .lean();
      if (!request) {
        throw new NotFoundError("AdminManualReviewRequest not found");
      }
      return request;
    } catch (error) {
      logger.error(
        "method getAdminManualReviewRequestById in adminService failed",
        error,
      );
      throw error;
    }
  }
  async updateAdminManualReviewRequests(id, data) {
    try {
      const payload = { ...(data || {}) };
      if (payload.status === "approved") payload.status = "accepted";
      if (payload.status === "rejected") payload.status = "cancelled";

      const updated = await AdminManualReviewRequests.findByIdAndUpdate(
        id,
        payload,
        { new: true },
      ).populate("userId");
      if (!updated) {
        throw new NotFoundError("AdminManualReviewRequest not found");
      }

      // Dispatch bidirectional notification to user
      const targetUser = updated.userId;
      const targetUserId = targetUser?._id || targetUser;

      if (targetUserId) {
        const isApproved = updated.status === "accepted";
        const isCancelled = updated.status === "cancelled";
        const statusText = isApproved
          ? "approved"
          : isCancelled
            ? "rejected"
            : "updated";

        const title = `${updated.service_type} Review Quote ${isApproved ? "Approved" : isCancelled ? "Rejected" : "Updated"}`;
        const description =
          data.notes ||
          data.reason ||
          `Your  ${updated.service_type} request status has been ${statusText}.`;

        const userDoc =
          typeof targetUser === "object" && targetUser?._id
            ? targetUser
            : await User.findById(targetUserId).select("fcmtoken email").lean();

        await sendNotification({
          user: targetUserId.toString(),
          to_id: targetUserId.toString(),
          type: "request",
          title,
          description,
          fcmtoken: userDoc?.fcmtoken || "",
          email: userDoc?.email || "",
          request: updated._id,
          isImportant: true,
          noti: true,
          metadata: {
            requestId: updated._id.toString(),
            status: updated.status,
            price: (updated.metadata?.price ?? data.price ?? "").toString(),
          },
        });

        if (io) {
          try {
            io.to(`user_${targetUserId.toString()}`).emit(
              "manual-review-updated",
              {
                success: true,
                message: `Your quote request has been ${statusText}.`,
                data: updated,
              },
            );
          } catch (emitErr) {
            logger.error("manual-review-updated emit failed", emitErr);
          }
        }
      }

      return updated;
    } catch (error) {
      logger.error(
        "method updateAdminManualReviewRequests in adminService failed",
        error,
      );
      throw error;
    }
  }
  async deleteAdminManualReviewRequests(id) {
    try {
      const updated = await AdminManualReviewRequests.findByIdAndUpdate(
        id,
        { status: "deleted" },
        { new: true },
      );
      if (!updated) {
        throw new NotFoundError("AdminManualReviewRequest not found");
      }
      return updated;
    } catch (error) {
      logger.error(
        "method deleteAdminManualReviewRequests in adminService failed",
        error,
      );
      throw error;
    }
  }

  async getUserbyService(service_type, id, page, limit, search) {
    try {
      const pageNum = Math.max(1, parseInt(page) || 1);
      const limitNum = Math.max(1, parseInt(limit) || 10);
      const skip = (pageNum - 1) * limitNum;
      const trimmedId = String(id || "").trim();
      const rawType = String(service_type || "")
        .trim()
        .toLowerCase()
        .replace(/[\s_-]+/g, "");

      const isDumpster =
        rawType.includes("dumbster") || rawType.includes("dumpster");
      const isPorta =
        rawType.includes("portapotty") || rawType.includes("porta");
      const isJunk = rawType.includes("junk");
      const isTree = rawType.includes("tree");
      const needsServiceObjectId =
        isDumpster || isPorta || (!isJunk && !isTree);

      const isValidObjectId = /^[a-fA-F0-9]{24}$/.test(trimmedId);
      let objectId = null;
      if (isValidObjectId) {
        objectId = new mongoose.Types.ObjectId(trimmedId);
      }

      // Dumpster / Porta Potty filter by catalog id. Junk / Tree Removal list
      // approved providers and accept any id (including dummy values).
      if (needsServiceObjectId && !objectId) {
        throw new BadRequestError("Invalid service ID format");
      }

      let Model;
      let matchStage;

      if (isDumpster) {
        Model = Dustbin;
        matchStage = {
          dumbster: objectId,
          status: "active",
          verify: true,
        };
      } else if (isPorta) {
        Model = Dustbin;
        matchStage = {
          portaPotty: objectId,
          status: "active",
          verify: true,
        };
      } else if (isJunk) {
        Model = JunkRemoval;
        matchStage = {
          status: "approved",
        };
      } else if (isTree) {
        Model = TreeRemoval;
        matchStage = { status: "approved" };
      } else {
        Model = Dustbin;
        matchStage = {
          $or: [
            { dumbster: objectId },
            { portaPotty: objectId },
            { _id: objectId },
          ],
        };
      }

      const userLookupPipeline = [
        { $match: matchStage },
        {
          $lookup: {
            from: "users",
            localField: Model === Dustbin ? "user" : "userId",
            foreignField: "_id",
            as: "userDoc",
          },
        },
        { $unwind: "$userDoc" },
        {
          $match: {
            "userDoc.status": { $nin: ["deleted", "deactivated", "deactive"] },
          },
        },
      ];

      if (search && String(search).trim()) {
        const searchRegex = new RegExp(String(search).trim(), "i");
        userLookupPipeline.push({
          $match: {
            $or: [
              { "userDoc.name": searchRegex },
              { "userDoc.username": searchRegex },
              { "userDoc.email": searchRegex },
              { "userDoc.phone": searchRegex },
              { "userDoc.companyName": searchRegex },
              { "userDoc.company_name": searchRegex },
              { "userDoc.ownerFullName": searchRegex },
            ],
          },
        });
      }

      userLookupPipeline.push(
        {
          $project: {
            _id: 1,
            user: "$userDoc",
            dumbster: 1,
            portaPotty: 1,
            address: 1,
            location: 1,
            locationObject: 1,
            radius: 1,
            status: 1,
            type: 1,
            verify: 1,
            rejected: 1,
            quantity: 1,
            description: 1,
            availableQuantity: 1,
            order_extension_price: 1,
            createdAt: 1,
          },
        },
        {
          $facet: {
            data: [{ $skip: skip }, { $limit: limitNum }],
            totalCount: [{ $count: "count" }],
          },
        },
      );

      const aggregateResult = await Model.aggregate(userLookupPipeline);
      const facetResult = aggregateResult[0] || {};
      const users = facetResult.data || [];
      const total = facetResult.totalCount?.[0]?.count || 0;
      const totalPages = Math.ceil(total / limitNum) || 0;
      const hasNext = pageNum < totalPages;
      const hasNextPage = hasNext;

      return {
        users,
        data: users,
        total,
        page: pageNum,
        limit: limitNum,
        totalPages,
        hasNext,
        hasNextPage,
      };
    } catch (error) {
      logger.error("getUserbyService in adminService failed", error);
      throw error;
    }
  }

  async getAdminPaymentsLedger(options = {}) {
    const {
      page = 1,
      limit = 15,
      status = 'all',
      search = '',
      serviceType,
      service_type,
      startDate,
      endDate,
    } = options;

    const parsedPage = Math.max(1, parseInt(page, 10) || 1);
    const parsedLimit = Math.max(1, parseInt(limit, 10) || 15);
    const skip = (parsedPage - 1) * parsedLimit;

    const andConditions = [];

    // Status filter
    if (status === 'in_process') {
      andConditions.push({ status: { $in: ['pending', 'accepted'] }, refunded: { $ne: true } });
    } else if (status === 'on_hold') {
      // Provider not paid yet, or an extra weight share is still owed (utils/providerPayout.js).
      andConditions.push({
        status: 'completed',
        refunded: { $ne: true },
        $or: [{ transfer: { $ne: true } }, { 'metadata.overagePayoutsOwed.0': { $exists: true } }],
      });
    } else if (status === 'released') {
      andConditions.push({
        status: 'completed',
        transfer: true,
        refunded: { $ne: true },
        'metadata.overagePayoutsOwed.0': { $exists: false },
      });
    } else if (status === 'refunded') {
      andConditions.push({ $or: [{ status: 'cancelled' }, { refunded: true }] });
    }

    // Service Type filter
    const activeService = (service_type || serviceType || '').toLowerCase().trim();
    if (activeService && activeService !== 'all') {
      if (activeService.includes('porta') || activeService.includes('potty')) {
        andConditions.push({
          $or: [
            { service_type: { $regex: /porta/i } },
            { category: { $regex: /porta/i } },
          ],
        });
      } else if (activeService.includes('junk')) {
        andConditions.push({
          $or: [
            { service_type: { $regex: /junk/i } },
            { category: { $regex: /junk/i } },
          ],
        });
      } else if (activeService.includes('tree')) {
        andConditions.push({
          $or: [
            { service_type: { $regex: /tree/i } },
            { category: { $regex: /tree/i } },
          ],
        });
      } else if (activeService.includes('dump') || activeService.includes('dumb')) {
        andConditions.push({
          $or: [
            { service_type: { $regex: /dump|dumb/i } },
            { category: { $regex: /dump|dumb/i } },
            { service_type: { $exists: false } },
            { service_type: null },
            { service_type: '' },
          ],
        });
      }
    }

    // Date range filter
    if (startDate || endDate) {
      const dateRange = {};
      if (startDate) dateRange.$gte = new Date(startDate);
      if (endDate) dateRange.$lte = new Date(endDate);
      andConditions.push({ createdAt: dateRange });
    }

    // Search filter
    if (search && typeof search === 'string' && search.trim()) {
      const s = search.trim();
      const regex = new RegExp(s, 'i');

      const matchingUsers = await User.find({
        $or: [
          { name: regex },
          { comp_name: regex },
          { email: regex },
          { phone: regex },
        ]
      }).select('_id');
      const userIds = matchingUsers.map(u => u._id);

      andConditions.push({
        $or: [
          { orderNumber: regex },
          { paymentId: regex },
          { address: regex },
          { user: { $in: userIds } },
          { to_id: { $in: userIds } },
        ]
      });
    }

    const filterQuery = andConditions.length > 0 ? { $and: andConditions } : {};

    const calculateOrderFinancials = (ord) => {
      const gross = Number(ord.price) || 0;
      let addonFees = 0;
      if (ord.driveaway) addonFees += 50;
      if (ord.cancelation) addonFees += 39;
      const base = Math.max(0, gross - addonFees);
      const platformFee = Math.round((base * 0.15) * 100) / 100;
      const totalPlatformCut = Math.round((platformFee + addonFees) * 100) / 100;
      const netProviderIncome = Math.round((base - platformFee) * 100) / 100;

      let paymentStatus = 'in_process';
      if (ord.refunded || ord.status === 'cancelled') {
        paymentStatus = 'refunded';
      } else if (ord.status === 'completed') {
        const owesOverage = Array.isArray(ord.metadata?.overagePayoutsOwed) && ord.metadata.overagePayoutsOwed.length > 0;
        if (ord.transfer && !owesOverage) {
          paymentStatus = 'released';
        } else {
          paymentStatus = 'on_hold';
        }
      } else {
        paymentStatus = 'in_process';
      }

      return {
        grossAmount: gross,
        addonFees,
        platformFee,
        totalPlatformCut,
        netProviderIncome,
        paymentStatus,
      };
    };

    const [orders, totalOrders, allOrders] = await Promise.all([
      Order.find(filterQuery)
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(parsedLimit)
        .populate('user', 'name comp_name email phone profilePicture')
        .populate('to_id', 'name comp_name email phone profilePicture')
        .populate('dumbster', 'name size price tons weight user')
        .populate('dustbin', 'name size price tons weight user')
        .populate('portaPotty', 'name price user')
        .lean(),
      Order.countDocuments(filterQuery),
      Order.find({}, 'price driveaway cancelation status transfer refunded metadata.overagePayoutsOwed').lean(),
    ]);

    const totalPages = totalOrders === 0 ? 0 : Math.ceil(totalOrders / parsedLimit);

    const formattedOrders = orders.map((order) => {
      const financials = calculateOrderFinancials(order);
      const provider = order.to_id || order.dumbster?.user || order.dustbin?.user || null;
      return {
        _id: order._id,
        orderNumber: order.orderNumber || String(order._id).slice(-6).toUpperCase(),
        serviceType: order.service_type || 'Dumpster',
        address: order.address,
        createdAt: order.createdAt,
        paymentType: order.payment_type || 'stripe',
        paymentId: order.paymentId || null,
        transfer: Boolean(order.transfer),
        transferId: order.transferId || null,
        refunded: Boolean(order.refunded),
        status: order.status,
        customer: {
          _id: order.user?._id,
          name: order.user?.name || 'Customer',
          email: order.user?.email,
          phone: order.user?.phone,
        },
        provider: provider ? {
          _id: provider._id,
          name: provider.name || provider.comp_name || 'Provider',
          comp_name: provider.comp_name,
          email: provider.email,
          phone: provider.phone,
        } : null,
        financials,
      };
    });

    let totalPlatformRevenue = 0;
    let totalProviderIncome = 0;
    let inProcessVolume = 0;
    let onHoldVolume = 0;
    let releasedVolume = 0;
    let refundedVolume = 0;

    let inProcessCount = 0;
    let onHoldCount = 0;
    let releasedCount = 0;
    let refundedCount = 0;

    for (const ord of allOrders) {
      const {
        grossAmount,
        totalPlatformCut,
        netProviderIncome,
        paymentStatus
      } = calculateOrderFinancials(ord);

      if (paymentStatus === 'in_process') {
        inProcessCount += 1;
        inProcessVolume += grossAmount;
      } else if (paymentStatus === 'on_hold') {
        onHoldCount += 1;
        onHoldVolume += netProviderIncome;
        totalPlatformRevenue += totalPlatformCut;
        totalProviderIncome += netProviderIncome;
      } else if (paymentStatus === 'released') {
        releasedCount += 1;
        releasedVolume += netProviderIncome;
        totalPlatformRevenue += totalPlatformCut;
        totalProviderIncome += netProviderIncome;
      } else if (paymentStatus === 'refunded') {
        refundedCount += 1;
        refundedVolume += grossAmount;
      }
    }

    const summary = {
      totalPlatformRevenue: Math.round(totalPlatformRevenue * 100) / 100,
      totalProviderIncome: Math.round(totalProviderIncome * 100) / 100,
      inProcessVolume: Math.round(inProcessVolume * 100) / 100,
      onHoldVolume: Math.round(onHoldVolume * 100) / 100,
      releasedVolume: Math.round(releasedVolume * 100) / 100,
      refundedVolume: Math.round(refundedVolume * 100) / 100,
      counts: {
        all: allOrders.length,
        in_process: inProcessCount,
        on_hold: onHoldCount,
        released: releasedCount,
        refunded: refundedCount,
      },
    };

    return {
      orders: formattedOrders,
      summary,
      pagination: {
        total: totalOrders,
        page: parsedPage,
        limit: parsedLimit,
        totalPages,
      },
    };
  }
}
const AdminService = new adminService();
export default AdminService;
