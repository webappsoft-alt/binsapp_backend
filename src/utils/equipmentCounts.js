import mongoose from "mongoose";
import Dustbin from "../models/Dustbin.js";
import User from "../models/User.js";

export const PENDING_EQUIPMENT_MATCH = {
  status: "active",
  verify: false,
  rejected: false,
};

export const getPendingEquipmentOwnerIds = async () => {
  const pendingOwnerIds = await Dustbin.distinct("user", PENDING_EQUIPMENT_MATCH);
  return User.distinct("_id", {
    _id: { $in: pendingOwnerIds },
    status: { $ne: "deleted" },
  });
};

export const getPendingDumpsterOwnerIds = () =>
  Dustbin.distinct("user", {
    ...PENDING_EQUIPMENT_MATCH,
    $or: [{ portaPotty: null }, { portaPotty: { $exists: false } }],
  });

/**
 * Mongo aggregation expression that treats missing/null/<=0 bin quantity as 1.
 */
export const quantityExpr = {
  $cond: [{ $lte: [{ $ifNull: ["$quantity", 0] }, 0] }, 1, "$quantity"],
};

export const emptyEquipmentCounts = () => ({
  pendingCount: 0,
  verifyCount: 0,
  rejectCount: 0,
  PortaPottypendingCount: 0,
  PortaPottyverifyCount: 0,
  PortaPottyrejectCount: 0,
  binsCount: 0,
});

/**
 * Aggregate active dumpster and porta-potty quantities per owner using the
 * Dustbin document's `quantity` field rather than listing row count.
 */
export async function getUsersEquipmentQuantityMap(userIds = []) {
  const objectIds = (Array.isArray(userIds) ? userIds : [])
    .map((id) => {
      try {
        if (!id) return null;
        return id instanceof mongoose.Types.ObjectId
          ? id
          : new mongoose.Types.ObjectId(String(id));
      } catch {
        return null;
      }
    })
    .filter(Boolean);

  const map = new Map();
  if (objectIds.length === 0) return map;

  const isPortaPotty = { $ne: [{ $ifNull: ["$portaPotty", null] }, null] };
  const isDumpster = {
    $and: [
      { $eq: [{ $ifNull: ["$portaPotty", null] }, null] },
      { $ne: [{ $ifNull: ["$dumbster", null] }, null] },
    ],
  };
  const isVerified = {
    $and: [
      { $eq: [{ $ifNull: ["$verify", false] }, true] },
      { $ne: [{ $ifNull: ["$rejected", false] }, true] },
    ],
  };
  const isRejected = {
    $and: [
      { $ne: [{ $ifNull: ["$verify", false] }, true] },
      { $eq: [{ $ifNull: ["$rejected", false] }, true] },
    ],
  };
  const isPending = {
    $and: [
      { $ne: [{ $ifNull: ["$verify", false] }, true] },
      { $ne: [{ $ifNull: ["$rejected", false] }, true] },
    ],
  };

  const rows = await Dustbin.aggregate([
    {
      $match: {
        user: { $in: objectIds },
        status: "active",
      },
    },
    {
      $group: {
        _id: "$user",
        pendingCount: {
          $sum: { $cond: [{ $and: [isDumpster, isPending] }, quantityExpr, 0] },
        },
        verifyCount: {
          $sum: { $cond: [{ $and: [isDumpster, isVerified] }, quantityExpr, 0] },
        },
        rejectCount: {
          $sum: { $cond: [{ $and: [isDumpster, isRejected] }, quantityExpr, 0] },
        },
        PortaPottypendingCount: {
          $sum: { $cond: [{ $and: [isPortaPotty, isPending] }, quantityExpr, 0] },
        },
        PortaPottyverifyCount: {
          $sum: { $cond: [{ $and: [isPortaPotty, isVerified] }, quantityExpr, 0] },
        },
        PortaPottyrejectCount: {
          $sum: { $cond: [{ $and: [isPortaPotty, isRejected] }, quantityExpr, 0] },
        },
      },
    },
  ]);

  for (const row of rows) {
    const counts = {
      pendingCount: Number(row.pendingCount || 0),
      verifyCount: Number(row.verifyCount || 0),
      rejectCount: Number(row.rejectCount || 0),
      PortaPottypendingCount: Number(row.PortaPottypendingCount || 0),
      PortaPottyverifyCount: Number(row.PortaPottyverifyCount || 0),
      PortaPottyrejectCount: Number(row.PortaPottyrejectCount || 0),
    };
    counts.binsCount =
      counts.pendingCount + counts.verifyCount + counts.rejectCount;
    map.set(String(row._id), counts);
  }

  return map;
}

/**
 * Recompute and persist an owner's summed dumpster & porta-potty quantities.
 */
export async function syncUserEquipmentCounts(userOrId) {
  if (!userOrId) return null;
  const user =
    typeof userOrId === "object" && typeof userOrId.save === "function"
      ? userOrId
      : await User.findById(userOrId?._id || userOrId);
  if (!user) return null;

  const countsMap = await getUsersEquipmentQuantityMap([user._id]);
  const counts = countsMap.get(String(user._id)) || emptyEquipmentCounts();

  Object.assign(user, counts);
  await user.save();
  return user;
}

/**
 * Overlay live summed bin/porta-potty quantities onto a list of user records.
 */
export async function hydrateUsersEquipmentCounts(users = []) {
  if (!Array.isArray(users) || users.length === 0) return users;
  const userIds = users.map((u) => u?._id).filter(Boolean);
  const countsMap = await getUsersEquipmentQuantityMap(userIds);

  return users.map((entry) => {
    const obj = entry?.toObject ? entry.toObject() : { ...entry };
    const counts = countsMap.get(String(obj._id || "")) || emptyEquipmentCounts();
    return {
      ...obj,
      ...counts,
    };
  });
}
