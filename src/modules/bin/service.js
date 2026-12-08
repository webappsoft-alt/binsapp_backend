import Dustbin from "../../models/Dustbin.js";
import User from "../../models/User.js";
import logger from "../../config/logger.js";
import Support from "../../models/Support.js";
import {
  BadRequestError,
  NotFoundError,
  ConflictError,
  ForbiddenError,
} from "../../utils/apiError.js";

const isAdminActor = (actor) =>
  actor?.role === "admin" || actor?.role === "superadmin";

/** Load a listing and make sure the caller owns it (or is an admin). */
async function findOwnedBinOrThrow(id, actor) {
  if (!mongoose.isValidObjectId(id)) {
    throw new NotFoundError("Bin not found");
  }
  const existing = await Dustbin.findById(id).select("user").lean();
  if (!existing) {
    throw new NotFoundError("Bin not found");
  }
  if (!actor || (!isAdminActor(actor) && String(existing.user) !== String(actor._id))) {
    throw new ForbiddenError("You can only change your own listings.");
  }
  return existing;
}
import { sendNotification } from "../../utils/notifications.js";
import { serviceRejectedTemplate } from "../../utils/emailTemplate.js";
import redisClient from "../../config/redis.js";
import mongoose from "mongoose";
import { io } from "../../socket/socket.js";
import {
  quantityExpr,
  emptyEquipmentCounts,
  getUsersEquipmentQuantityMap,
  syncUserEquipmentCounts,
} from "../../utils/equipmentCounts.js";
class BinService {
  _isPortaPottyBin(bin) {
    return bin?.portaPotty != null;
  }

  async _syncPortaPottyUserCounts(user) {
    return syncUserEquipmentCounts(user);
  }

  _buildDumpsterQuery(baseQuery) {
    const q = { ...baseQuery };
    delete q.portaPotty;
    delete q.$or;
    return {
      ...q,
      dumbster: { $ne: null },
      $or: [{ portaPotty: null }, { portaPotty: { $exists: false } }],
    };
  }

  _buildPortaPottyQuery(baseQuery) {
    const q = { ...baseQuery };
    delete q.dumbster;
    delete q.$or;
    delete q.portaPotty;
    return { ...q, portaPotty: { $ne: null } };
  }

  async _aggregateAdminBinMetrics(
    filterQuery,
    userId,
    { scopeUserQuantityByService = false } = {},
  ) {
    const totalQuantityResult = await Dustbin.aggregate([
      { $match: filterQuery },
      { $group: { _id: null, totalQuantity: { $sum: quantityExpr } } },
    ]);

    let totalQuantity = 0;
    if (userId) {
      const userMatch = {
        user: new mongoose.Types.ObjectId(userId),
        status: "active",
      };
      if (scopeUserQuantityByService) {
        if (filterQuery.portaPotty != null) {
          userMatch.portaPotty = filterQuery.portaPotty;
        } else {
          userMatch.dumbster = { $ne: null };
          userMatch.$or = [
            { portaPotty: null },
            { portaPotty: { $exists: false } },
          ];
        }
      }
      const totalUserQuantityResult = await Dustbin.aggregate([
        { $match: userMatch },
        { $group: { _id: null, totalQuantity: { $sum: quantityExpr } } },
      ]);
      totalQuantity =
        totalUserQuantityResult.length > 0
          ? totalUserQuantityResult[0].totalQuantity
          : 0;
    }

    const total =
      totalQuantityResult.length > 0 ? totalQuantityResult[0].totalQuantity : 0;
    const totalbins = await Dustbin.countDocuments(filterQuery);

    return { total, totalbins, totalQuantity };
  }

  async _aggregateVerificationStats(filterQuery) {
    const stats = await Dustbin.aggregate([
      { $match: filterQuery },
      {
        $group: {
          _id: null,
          verify: {
            $sum: {
              $cond: [
                { $and: ["$verify", { $eq: ["$rejected", false] }] },
                1,
                0,
              ],
            },
          },
          pending: {
            $sum: {
              $cond: [
                {
                  $and: [
                    { $eq: ["$verify", false] },
                    { $eq: ["$rejected", false] },
                  ],
                },
                1,
                0,
              ],
            },
          },
          reject: {
            $sum: {
              $cond: [
                { $and: [{ $eq: ["$verify", false] }, "$rejected"] },
                1,
                0,
              ],
            },
          },
          verifyQuantity: {
            $sum: {
              $cond: [
                { $and: ["$verify", { $eq: ["$rejected", false] }] },
                quantityExpr,
                0,
              ],
            },
          },
          pendingQuantity: {
            $sum: {
              $cond: [
                {
                  $and: [
                    { $eq: ["$verify", false] },
                    { $eq: ["$rejected", false] },
                  ],
                },
                quantityExpr,
                0,
              ],
            },
          },
          rejectQuantity: {
            $sum: {
              $cond: [
                { $and: [{ $eq: ["$verify", false] }, "$rejected"] },
                quantityExpr,
                0,
              ],
            },
          },
        },
      },
    ]);
    return (
      stats[0] || {
        verify: 0,
        pending: 0,
        reject: 0,
        verifyQuantity: 0,
        pendingQuantity: 0,
        rejectQuantity: 0,
      }
    );
  }

  /**
   * Real-time hint for the provider sidebar / Equipment page: tells the owner
   * that one of their units changed review status so counts can refresh.
   * Sockets join the `user_<id>` room (see socket.js), so emit there.
   */
  _emitEquipmentStatus(dustbin, kind, status) {
    try {
      const ownerId = dustbin?.user?._id?.toString?.() || dustbin?.user?.toString?.();
      if (!ownerId || !io) return;
      io.to(`user_${ownerId}`).emit("equipment:status_update", {
        binId: dustbin?._id?.toString?.() || null,
        kind,
        status,
      });
    } catch (err) {
      logger.warn(`equipment:status_update emit failed: ${err?.message}`);
    }
  }

  async _verifyDumpsterReject(id, { reason, userId }) {
    const dustbin = await Dustbin.findByIdAndUpdate(
      id,
      { rejected: true, verify: false },
      { new: true },
    ).populate(["user", "dumbster", "portaPotty"]);

    await syncUserEquipmentCounts(dustbin.user._id);

    const dumpsterReason =
      String(reason || "").trim() ||
      "Your submission did not meet our verification requirements.";
    await sendNotification({
      user: userId,
      to_id: dustbin.user._id,
      description: `Your dumpster listing was rejected. Reason: ${dumpsterReason}`,
      type: "dustbin",
      title: "Dumpster Listing Rejected",
      fcmtoken: dustbin.user.fcmtoken,
      dustbin: id,
      email: dustbin.user?.email || "",
      customEmailTemplate: true,
      html: serviceRejectedTemplate(
        dustbin.user?.name || "there",
        dumpsterReason,
        "Dumpster Listing",
      ),
    });
    this._emitEquipmentStatus(dustbin, "dumpster", "rejected");
    const updatedDustbin = await Dustbin.findById(id).populate([
      "user",
      "dumbster",
      "portaPotty",
    ]);
    return updatedDustbin;
  }

  async _verifyPortaPottyReject(id, { reason, userId }) {
    const dustbin = await Dustbin.findByIdAndUpdate(
      id,
      { rejected: true, verify: false },
      { new: true },
    ).populate(["user", "dumbster", "portaPotty"]);

    const user = await User.findById(dustbin.user._id);
    await this._syncPortaPottyUserCounts(user);

    const portaPottyReason =
      String(reason || "").trim() ||
      "Your submission did not meet our verification requirements.";
    await sendNotification({
      user: userId,
      to_id: dustbin.user._id,
      description: `Your porta potty listing was rejected. Reason: ${portaPottyReason}`,
      type: "dustbin",
      title: "Porta Potty Listing Rejected",
      fcmtoken: dustbin.user.fcmtoken,
      dustbin: id,
      email: dustbin.user?.email || "",
      customEmailTemplate: true,
      html: serviceRejectedTemplate(
        dustbin.user?.name || "there",
        portaPottyReason,
        "Porta Potty Listing",
      ),
    });
    this._emitEquipmentStatus(dustbin, "porta-potty", "rejected");

    const updatedDustbin = await Dustbin.findById(id).populate([
      "user",
      "dumbster",
      "portaPotty",
    ]);
    return updatedDustbin;
  }

  async _verifyDumpsterApprove(id, { userId }) {
    const dustbin = await Dustbin.findByIdAndUpdate(
      id,
      {
        verify: true,
        rejected: false,
      },
      { new: true },
    ).populate(["user", "dumbster", "portaPotty"]);

    await syncUserEquipmentCounts(dustbin.user._id);

    await sendNotification({
      user: userId,
      to_id: dustbin.user._id,
      description: "Your dumpster have been verified successfully!",
      type: "dustbin",
      title: "Dumpster Verification Complete",
      fcmtoken: dustbin.user.fcmtoken,
      dustbin: id,
      email: dustbin.user?.email || "",
    });

    const previousData = await this.getUserBadgeData(
      dustbin.user._id.toString(),
    );
    const updateData = { bin: Number(previousData?.bin) || 0 + 1 };
    await this.updateBadgeCount(dustbin.user._id.toString(), updateData);
    const userData = await this.getUserBadgeData(dustbin.user._id.toString());
    io.to(dustbin.user._id.toString()).emit("bin-approve", userData);
    this._emitEquipmentStatus(dustbin, "dumpster", "approved");
    const udpatedbin = await Dustbin.findById(id).populate("user");
    return udpatedbin;
  }

  async _verifyPortaPottyApprove(id, { userId }) {
    const dustbin = await Dustbin.findByIdAndUpdate(
      id,
      {
        verify: true,
        rejected: false,
      },
      { new: true },
    ).populate(["user", "dumbster", "portaPotty"]);

    const user = await User.findById(dustbin.user._id);
    await this._syncPortaPottyUserCounts(user);

    await sendNotification({
      user: userId,
      to_id: dustbin.user._id,
      description: "Your porta potty listing has been verified successfully!",
      type: "dustbin",
      title: "Porta Potty Verification Complete",
      fcmtoken: dustbin.user.fcmtoken,
      dustbin: id,
      email: dustbin.user?.email || "",
    });

    io.to(dustbin.user._id.toString()).emit("porta-potty-approve", {
      PortaPottypendingCount: user.PortaPottypendingCount,
      PortaPottyverifyCount: user.PortaPottyverifyCount,
      PortaPottyrejectCount: user.PortaPottyrejectCount,
    });
    this._emitEquipmentStatus(dustbin, "porta-potty", "approved");

    const updatedBin = await Dustbin.findById(id).populate([
      "user",
      "dumbster",
      "portaPotty",
    ]);
    return updatedBin;
  }

  async createBin(userId, binData) {
    try {
      const bin = await Dustbin.create({
        ...binData,
        user: userId,
      });

      const user = await User.findById(userId);
      if (user && binData.insurancefile && !user.insuranceFile) {
        user.insuranceFile = String(binData.insurancefile);
        user.isInsured = true;
        await user.save();
      }
      const syncedUser = (await syncUserEquipmentCounts(user || userId)) || user;
      const isPortaPotty = binData.portaPotty ? true : false;
      const adminUser = await User.findOne({ role: "admin" }).lean();
      if (adminUser && syncedUser) {
        await sendNotification({
          to_id: adminUser._id,
          user: syncedUser._id,
          type: "dustbin",
          relatedEntities: {
            bin: bin._id,
          },
          action: {
            type: "create",
            target: bin._id,
            label: "Create",
          },
          priority: 1,
          title: `New ${isPortaPotty ? "Porta Potty" : "Bin"} Request`,
          description: `${syncedUser.name} has created a new ${isPortaPotty ? "porta potty" : "bin"}`,
        });
        io.to(adminUser._id.toString()).emit("admin-noti", {
          bin,
          user: syncedUser,
        });
      }
      return bin;
    } catch (error) {
      console.log(error);
      logger.error(error);
      throw error;
    }
  }
  async updateBin(id, binData, actor) {
    try {
      await findOwnedBinOrThrow(id, actor);
      const update = { ...binData };
      // Owner and verification can't be changed through a normal edit.
      delete update.user;
      delete update.userId;
      if (!isAdminActor(actor)) {
        delete update.verify;
      }
      if (
        update.quantity !== undefined &&
        update.quantity !== null &&
        update.quantity !== "" &&
        !(Number.isInteger(Number(update.quantity)) && Number(update.quantity) >= 1)
      ) {
        throw new BadRequestError("Quantity must be a whole number of at least 1.");
      }
      const bin = await Dustbin.findByIdAndUpdate(id, update, { new: true });
      if (!bin) {
        throw new NotFoundError("Bin not found");
      }
      await syncUserEquipmentCounts(bin.user);
      return bin;
    } catch (error) {
      console.log(error);
      logger.error(error);
      throw error;
    }
  }
  async getAllBins({
    page,
    limit,
    search,
    status = "active",
    sortBy,
    sortOrder,
    end_date,
    start_date,
    dumbster,
    lat,
    lng,
    radius,
    userId,
    type,
  }) {
    try {
      // console.log("type", type);
      const query = {};
      if (userId) {
        query.user = userId;
      }
      if (search) {
        query.$or = [
          { size: { $regex: search, $options: "i" } },
          { description: { $regex: search, $options: "i" } },
        ];
      }
      if (status) {
        query.status = status || "active";
      }
      if (end_date && start_date) {
        query.bookings = {
          $not: {
            $elemMatch: {
              $or: [
                {
                  startDate: { $lte: new Date(end_date) },
                  endDate: { $gte: new Date(start_date) },
                },
              ],
            },
          },
        };
      }
      if (dumbster) {
        query.dumbster = dumbster;
      }
      if (type === "portaPotty") {
        query.portaPotty = { $ne: null };
      } else if (type === "dumbster") {
        query.dumbster = { $ne: null };
        query.$or = [
          { portaPotty: { $eq: null } },
          { portaPotty: { $exists: false } },
        ];
      } else {
        query.dumbster = { $ne: null };
        query.$or = [
          { portaPotty: { $eq: null } },
          { portaPotty: { $exists: false } },
        ];
      }
      if (lat && lng) {
        radius = radius || 200000;
        query.location = {
          $geoWithin: {
            $centerSphere: [[lng, lat], radius / 6371000],
          },
        };
      }
      page = parseInt(page) || 1;
      limit = parseInt(limit) || 10;
      sortBy = sortBy || "createdAt";
      sortOrder = sortOrder || "desc";
      // console.log("query", query);
      const bins = await Dustbin.find(query)
        .populate(["user", "dumbster", "portaPotty"])
        .sort({ [sortBy]: sortOrder })
        .skip((page - 1) * limit)
        .limit(limit)
        .lean();
      const currentPageSize = bins.length;
      const total = await Dustbin.countDocuments(query);
      const totalPages = Math.ceil(total / limit);
      return { bins, total, page, limit, currentPageSize, totalPages };
    } catch (error) {
      console.log(error);
      logger.error(error);
      throw error;
    }
  }
  async checkBin() {
    try {
      const totalPendingSupports = await Support.countDocuments({
        attended: false,
      });

      const verificationGroup = {
        $group: {
          _id: null,
          verify: {
            $sum: {
              $cond: [
                { $and: ["$verify", { $eq: ["$rejected", false] }] },
                1,
                0,
              ],
            },
          },
          pending: {
            $sum: {
              $cond: [
                {
                  $and: [
                    { $eq: ["$verify", false] },
                    { $eq: ["$rejected", false] },
                  ],
                },
                1,
                0,
              ],
            },
          },
          reject: {
            $sum: {
              $cond: [
                { $and: [{ $eq: ["$verify", false] }, "$rejected"] },
                1,
                0,
              ],
            },
          },
        },
      };

      const basePipeline = (serviceMatch) => [
        {
          $lookup: {
            from: "users",
            localField: "user",
            foreignField: "_id",
            as: "u",
          },
        },
        { $unwind: "$u" },
        {
          $match: {
            "u.status": { $ne: "deleted" },
            status: "active",
            ...serviceMatch,
          },
        },
        verificationGroup,
      ];

      const [dustbinStats, portaPottyStats] = await Promise.all([
        Dustbin.aggregate(
          basePipeline({
            $or: [
              { portaPotty: null },
              { portaPotty: { $exists: false } },
            ],
          }),
        ),
        Dustbin.aggregate(
          basePipeline({
            portaPotty: { $ne: null },
          }),
        ),
      ]);

      const { verify, pending, reject } = dustbinStats[0] || {
        verify: 0,
        pending: 0,
        reject: 0,
      };
      const {
        verify: portaPottyVerify,
        pending: portaPottyPending,
        reject: portaPottyReject,
      } = portaPottyStats[0] || {
        verify: 0,
        pending: 0,
        reject: 0,
      };

      return {
        verify,
        pending,
        reject,
        totalPendingSupports,
        portaPottyVerify,
        portaPottyPending,
        portaPottyReject,
      };
    } catch (error) {
      console.log(error);
      logger.error(error);
      throw error;
    }
  }
  async adminSideBin({ query, page, limit, sorting, userId }) {
    try {
      // console.log("query", JSON.stringify(query, null, 2));
      const bins = await Dustbin.find(query)
        .populate(["user", "dumbster", "portaPotty"])
        .sort(sorting)
        .skip((page - 1) * limit)
        .limit(limit)
        .lean();
      const currentPageSize = bins.length;

      // Top-level metrics: exact same aggregation as before (incoming query + legacy user quantity)
      const primary = await this._aggregateAdminBinMetrics(query, userId, {
        scopeUserQuantityByService: false,
      });
      const totalPages = Math.ceil(primary.totalbins / limit);

      // Keep status tabs and page totals independent of the currently selected
      // verification filter. The listing still uses `query` above.
      const statsQuery = { ...query };
      delete statsQuery.verify;
      delete statsQuery.rejected;
      const dumpsterQuery = this._buildDumpsterQuery(statsQuery);
      const portaPottyQuery = this._buildPortaPottyQuery(statsQuery);

      const ownerIds = [
        ...(userId ? [userId] : []),
        ...bins.map((b) => b?.user?._id || b?.user).filter(Boolean),
      ];

      const [
        dumpsterMetrics,
        portaPottyMetrics,
        dumpsterStates,
        portaPottyStates,
        ownerCountsMap,
      ] = await Promise.all([
        this._aggregateAdminBinMetrics(dumpsterQuery, userId, {
          scopeUserQuantityByService: true,
        }),
        this._aggregateAdminBinMetrics(portaPottyQuery, userId, {
          scopeUserQuantityByService: true,
        }),
        this._aggregateVerificationStats(dumpsterQuery),
        this._aggregateVerificationStats(portaPottyQuery),
        getUsersEquipmentQuantityMap(ownerIds),
      ]);

      bins.forEach((b) => {
        if (b?.user && typeof b.user === "object" && b.user._id) {
          const liveCounts = ownerCountsMap.get(String(b.user._id));
          if (liveCounts) Object.assign(b.user, liveCounts);
        }
      });

      const ownerCounts = userId
        ? ownerCountsMap.get(String(userId)) || emptyEquipmentCounts()
        : undefined;

      return {
        bins,
        total: primary.total,
        page,
        limit,
        currentPageSize,
        totalPages,
        totalQuantity: primary.totalQuantity,
        totalbins: primary.totalbins,
        ...(ownerCounts ? { ownerCounts } : {}),
        dumpsters: {
          ...dumpsterMetrics,
          ...dumpsterStates,
        },
        portaPotties: {
          ...portaPottyMetrics,
          ...portaPottyStates,
        },
      };
    } catch (error) {
      console.log(error);
      logger.error(error);
      throw error;
    }
  }
  async createBinAdminSide(userId, binData) {
    try {
      const bin = await Dustbin.create({
        ...binData,
        verify: true,
        rejected: false,
        user: userId,
      });

      await syncUserEquipmentCounts(userId);
      return bin;
    } catch (error) {
      console.log(error);
      logger.error(error);
      throw error;
    }
  }
  async verifyBin(id, { status, reason, userId }) {
    try {
      const existingBin = await Dustbin.findById(id);
      if (!existingBin) {
        throw new NotFoundError("Bin not found");
      }

      const isPortaPotty = this._isPortaPottyBin(existingBin);

      if (status == "reject") {
        if (isPortaPotty) {
          return this._verifyPortaPottyReject(id, { reason, userId });
        }
        return this._verifyDumpsterReject(id, { reason, userId });
      }

      if (isPortaPotty) {
        return this._verifyPortaPottyApprove(id, { userId });
      }
      return this._verifyDumpsterApprove(id, { userId });
    } catch (error) {
      console.log(error);
      logger.error(error);
      throw error;
    }
  }
  async getUserBadgeData(userId) {
    try {
      const userKey = `user:${userId}`; // Define Redis key

      // Use promise-based Redis method for cleaner handling
      let userData = await redisClient.get(userKey);

      // If no data exists, initialize with default values
      if (!userData || Object.keys(userData).length === 0) {
        console.log(
          "No data found for user, initializing with default values.",
        );
        return {
          bin: 0,
        };
      }

      userData = Object.fromEntries(
        Object.entries(userData).map(([key, value]) => [key, parseInt(value)]),
      );

      // Return existing user data
      return userData;
    } catch (err) {
      console.error("Error fetching user data:", err);
      return { bin: [] };
    }
  }
  async updateBadgeCount(userId, updateData) {
    try {
      const userKey = `user:${userId}`; // Redis key pattern

      // Use promise-based Redis method for cleaner handling
      let userData = await redisClient.get(userKey);
      if (userData) {
        userData = JSON.parse(userData);
      }

      // If no data exists, initialize with default values
      if (!userData || Object.keys(userData).length === 0) {
        userData = {
          bin: 0,
        };
      }

      for (const [key, value] of Object.entries(updateData)) {
        userData[key] = value; // Replace existing values with new ones
      }

      await redisClient.set(userKey, JSON.stringify(userData));
    } catch (error) {
      console.error("Error updating badge count:", error);
    }
  }
  async deleteBin(id, actor) {
    try {
      await findOwnedBinOrThrow(id, actor);
      const dustbin = await Dustbin.findByIdAndUpdate(
        id,
        {
          status: "deactive",
          updatedAt: Date.now(),
        },
        { new: true },
      );
      if (!dustbin) {
        throw new NotFoundError("Bin not found");
      }
      await syncUserEquipmentCounts(dustbin.user);

      const updatedDustbin = await Dustbin.findById(id).populate("user");
      return updatedDustbin;
    } catch (error) {
      console.log(error);
      logger.error(error);
      throw error;
    }
  }

  async countryCounts(bins) {
    const countryCountMap = new Map();

    // Count bins by country
    bins.forEach((bin) => {
      const country = bin.locationObject?.country;

      // Only count if country exists and is not empty
      if (country && country.trim() !== "") {
        const currentCount = countryCountMap.get(country) || 0;
        countryCountMap.set(country, currentCount + bin.quantity);
      }
    });

    // Convert to object for easier use/sending in response
    const countryCounts = Object.fromEntries(countryCountMap);
    return countryCounts;
  }
  async cityCounts(bins) {
    const cityCountMap = new Map();

    // Count bins by country
    bins.forEach((bin) => {
      const city = bin.locationObject?.city;

      // Only count if country exists and is not empty
      if (city && city.trim() !== "") {
        const currentCount = cityCountMap.get(city) || 0;
        cityCountMap.set(city, currentCount + bin.quantity);
      }
    });

    // Convert to object for easier use/sending in response
    const cityCounts = Object.fromEntries(cityCountMap);
    return cityCounts;
  }
}

export default BinService;
