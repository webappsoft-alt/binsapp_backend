import { sendSMS } from "../../utils/sendSMS.js";
import OrderService from "./service.js";
import User from "../../models/User.js";
import Order from "../../models/Order.js";
import Tier from "../../models/Tier.js";
import JobSites from "../../models/JobSites.js";
import { PRICING_ROLES } from "../../utils/orderPricing.js";
import { toCustomerOrderView, toCustomerOrderViewOne } from "../../utils/customerOrderView.js";
import { sendEmail } from "../../utils/emailHelper.js";
import mongoose from "mongoose";
import logger from "../../config/logger.js";
import { RENTER_STATUS_GROUPS } from "./renterStatusGroups.js";
import { searchProviderRecords, providerDispatchStats, dispatchLaneQuery, dispatchFilterConditions } from "./providerSearch.js";
import { respondToRecurringRotation } from "../builderOffer/recurringRotationService.js";
const orderService = new OrderService();

export const respondToRecurringRotationController = async (req, res, next) => {
  try {
    const data = await respondToRecurringRotation({
      orderId: req.params.id,
      loadNumber: req.body?.loadNumber,
      providerId: req.user._id,
      status: req.body?.status,
    });
    res.status(200).json({
      success: true,
      message: `Recurring rotation ${data.status}.`,
      data,
    });
  } catch (error) {
    next(error);
  }
};

export const fetchrequestOrder = async (req, res, next) => {
  try {
    const userId = req.user._id;
    const { page, limit, status } = req.query;
    // const id = req.params.id;
    let query = {};
    if (status) {
      query.status = status;
    } else {
      query.status = "pending";
    }
    // const tier = await Tier.findOne({ level: req.user.operatorStats.tier });
    // // if (id) {
    // //   query._id = { $lt: id };
    // // }
    // // query.user = userId;
    // if (tier) {
    //   const cutoffTime = new Date(
    //     Date.now() - tier.dispatchDelaySeconds * 1000,
    //   );
    //   query.createdAt = { $gte: cutoffTime };
    // }
    query.rejected_by = { $nin: [userId] };
    query.userIds = { $in: [userId] };
    if (!status || status === "pending") {
      query.to_id = null;
      // Wallet bookings reserve funds internally and store paymentId: null.
      // Stripe/card bookings always have a paymentId hold — same rule as
      // send-request-rentee duplicate-order guard in socket.js.
      query.$or = [
        { paymentId: { $ne: null } },
        { payment_type: "wallet" },
        { payment_type: "invoice" },
      ];
    }
    // console.log(query, "query");
    const orders = await orderService.fetchrequestOrder(
      query,
      parseInt(page),
      parseInt(limit),
      PRICING_ROLES.OWNER,
    );
    // await orderService.append();
    res.status(200).json(orders);
  } catch (error) {
    next(error);
  }
};

export const fetchUserrequests = async (req, res, next) => {
  try {
    const userId = req.user._id;
    const { page, limit, status } = req.query;
    const id = req.params.id;
    let query = {};
    if (status) {
      query.status = status;
    } else {
      query.status = "pending";
    }
    if (id) {
      query._id = { $lt: id };
    }
    query.rejected_by = { $nin: [userId] };
    query.accepted_by = { $nin: [userId] };
    query.userIds = { $in: [userId] };
    const orders = await orderService.fetchrequestOrder(
      query,
      parseInt(page),
      parseInt(limit),
      PRICING_ROLES.OWNER,
    );
    res.status(200).json(orders);
  } catch (error) {
    next(error);
  }
};

// Provider portal header search: jobs, leads, estimates and customers for this provider.
export const renterSearch = async (req, res, next) => {
  try {
    const data = await searchProviderRecords(req.user._id, req.query.q);
    res.status(200).json({ success: true, data });
  } catch (error) {
    next(error);
  }
};

// Dispatch board stage counts (separate from the jobs list so tabs always show true totals).
export const renterDispatchStats = async (req, res, next) => {
  try {
    const data = await providerDispatchStats(req.user._id, { service: req.query.service, search: req.query.search });
    res.status(200).json({ success: true, data });
  } catch (error) {
    next(error);
  }
};

// One dispatch lane, paginated (board / split view "See more").
export const renterDispatchLane = async (req, res, next) => {
  try {
    const query = dispatchLaneQuery(req.user._id, String(req.query.lane || ""));
    if (!query) return res.status(400).json({ success: false, message: "Unknown lane" });
    const extra = await dispatchFilterConditions({ service: req.query.service, search: req.query.search });
    if (extra.length) query.$and = [...(query.$and || []), ...extra];
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.min(50, Math.max(1, parseInt(req.query.limit, 10) || 10));
    const data = await orderService.renteeOrder(query, page, limit, PRICING_ROLES.OWNER);
    res.status(200).json({ success: true, data });
  } catch (error) {
    next(error);
  }
};

export const renterStats = async (req, res, next) => {
  try {
    const userId = req.user._id;
    const stats = await orderService.renterStats(userId);
    res.status(200).json({
      success: true,
      data: stats,
    });
  } catch (error) {
    next(error);
  }
};

/**
 * Customer Orders page tab counts: per service and per status.
 * Same owner rule as renteeOrder (query.user = the customer).
 * -> { services: { all|dumpster|tree|junk|porta: { all, pending, accepted, completed, cancelled } } }
 */
export const renteeOrderCounts = async (req, res, next) => {
  try {
    const rows = await Order.aggregate([
      { $match: { user: new mongoose.Types.ObjectId(String(req.user._id)), isDeleted: { $ne: true } } },
      { $group: { _id: { s: "$service_type", st: "$status" }, n: { $sum: 1 } } },
    ]);
    const KEY = { Dumbster: "dumpster", "Tree Removal": "tree", "Junk Removal": "junk", "Porta Potty": "porta" };
    const blank = () => ({ all: 0, pending: 0, accepted: 0, completed: 0, cancelled: 0 });
    const services = { all: blank(), dumpster: blank(), tree: blank(), junk: blank(), porta: blank() };
    for (const r of rows) {
      const st = r._id?.st;
      if (!["pending", "accepted", "completed", "cancelled"].includes(st)) continue;
      const targets = [services.all];
      const k = KEY[r._id?.s];
      if (k) targets.push(services[k]);
      for (const t of targets) {
        t[st] += r.n;
        // "All" tab = pending + active + completed (same as the list API)
        if (st !== "cancelled") t.all += r.n;
      }
    }
    res.status(200).json({ success: true, data: { services } });
  } catch (error) {
    next(error);
  }
};

export const renteeOrder = async (req, res, next) => {
  try {
    const userId = req.user._id;
    const { page, limit, status = "all", otherId, service_type, search, jobSite } = req.query;
    // const id = req.params.id;
    let query = {};
    if (status === "all" || !status) {
      query.status = { $in: ["pending", "accepted", "completed"] };
    } else {
      query.status = status;
    }

    // otherId: another user's orders. Only admins see them all; anyone else
    // sees only the orders where they were that user's provider (to_id).
    // Before 2026-12-17 any logged-in user could read anyone's orders here.
    const otherUser = req.query.otherId ? String(req.query.otherId) : "";
    // Who is looking decides the prices: the customer (own orders), the
    // provider (their jobs for that customer) or an admin.
    let viewerRole = PRICING_ROLES.CUSTOMER;
    if (otherUser && otherUser !== String(userId)) {
      if (!mongoose.isValidObjectId(otherUser)) {
        return res.status(400).json({ success: false, message: "Invalid user id" });
      }
      query.user = otherUser;
      const isAdmin = ["admin", "superadmin"].includes(String(req.user?.role || ""));
      if (!isAdmin) query.to_id = userId;
      viewerRole = isAdmin ? PRICING_ROLES.ADMIN : PRICING_ROLES.OWNER;
    } else {
      query.user = userId;
    }
    const validServiceType = [
      "Dumbster",
      "Junk Removal",
      "Tree Removal",
      "Porta Potty",
    ];
    if (service_type && validServiceType.includes(service_type)) {
      query.service_type = service_type;
    }

    if (jobSite && typeof jobSite === "string" && jobSite !== "all") {
      if (mongoose.isValidObjectId(jobSite)) {
        query.jobSite = jobSite;
      } else {
        const safeSite = jobSite.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        const matchingSites = await JobSites.find({
          $or: [
            { siteName: { $regex: safeSite, $options: "i" } },
            { address: { $regex: safeSite, $options: "i" } },
          ],
        }).select("_id");
        const matchingIds = matchingSites.map((s) => s._id);
        query.$or = [
          { address: { $regex: safeSite, $options: "i" } },
          ...(matchingIds.length > 0 ? [{ jobSite: { $in: matchingIds } }] : []),
        ];
      }
    }

    if (search && typeof search === "string" && search.trim()) {
      const safeSearch = search.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const searchRegex = { $regex: safeSearch, $options: "i" };

      // Also search associated JobSites matching siteName or address
      const matchingSites = await JobSites.find({
        $or: [
          { siteName: searchRegex },
          { address: searchRegex },
          { poNumber: searchRegex },
        ],
      }).select("_id");
      const matchingSiteIds = (matchingSites || []).map((s) => s._id);

      const orConditions = [
        { address: searchRegex },
        { "metadata.poNumber": searchRegex },
        { poNumber: searchRegex },
        { orderNumber: searchRegex },
        { unitNumber: searchRegex },
        { "deliveryWorkflow.unitNumber": searchRegex },
        { materialInformation: searchRegex },
        { category: searchRegex },
        { notes: searchRegex },
        { instructions: searchRegex },
      ];

      if (matchingSiteIds.length > 0) {
        orConditions.push({ jobSite: { $in: matchingSiteIds } });
      }

      query.$or = orConditions;
    }

    const orders = await orderService.renteeOrder(
      query,
      parseInt(page),
      parseInt(limit),
      viewerRole,
    );
    // The customer's own list: hide the owner's earnings, add isRatedByMe.
    if (viewerRole === PRICING_ROLES.CUSTOMER && Array.isArray(orders?.orders)) {
      orders.orders = await toCustomerOrderView(orders.orders, userId);
    }
    res.status(200).json({
      success: true,
      message: "Orders fetched successfully",
      data: orders,
    });
  } catch (error) {
    next(error);
  }
};

export const renterCheckRate = async (req, res, next) => {
  try {
    const userId = req.user._id;
    const check = await orderService.renterCheckRate(userId);
    res.status(200).json({
      success: Boolean(check),
      message: check ? "Rate checked successfully" : "No pending ratings",
      data: check ? { ...check, order: check, success: true } : null,
      order: check || null,
    });
  } catch (error) {
    next(error);
  }
};

export const completeOrder = async (req, res, next) => {
  try {
    const userId = req.user._id;
    const applicationId = req.params.id;
    const { status } = req.body;
    const updatedSession = await orderService.completeOrder(
      applicationId,
      userId,
      status,
    );
    res.status(200).json(updatedSession);
  } catch (error) {
    next(error);
  }
};

export const updateOnItsWay = async (req, res, next) => {
  try {
    const userId = req.user._id;
    const orderId = req.params.id;
    const updatedSession = await orderService.updateOnItsWay(userId, orderId);
    res.status(200).json({
      success: true,
      message: "You have set order on its way to dropoff location.",
      data: updatedSession,
    });
  } catch (error) {
    next(error);
  }
};

export const fetchRenterOrder = async (req, res, next) => {
  try {
    const userId = req.user._id;
    const { page, limit, status } = req.query;
    const query = { to_id: userId };
    // Same status groups as renterStats().counts so tab lists and tab counts agree.
    // Server-side search (order #, address, service, customer name/email/phone).
    const search = String(req.query.search || "").trim().slice(0, 80);
    if (search) {
      const rx = new RegExp(search.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
      const matchedUsers = await User.find({
        $or: [{ name: rx }, { email: rx }, { phone: rx }, { comp_name: rx }],
      })
        .select("_id")
        .limit(200)
        .lean();
      query.$or = [
        { orderNumber: rx },
        { address: rx },
        { service_type: rx },
        ...(matchedUsers.length ? [{ user: { $in: matchedUsers.map((u) => u._id) } }] : []),
      ];
    }

    if (status === "deleted_customers") {
      // Jobs whose customer has since deleted their account.
      const customerIds = await Order.distinct("user", { to_id: userId });
      const deletedIds = await User.find({ _id: { $in: customerIds }, status: "deleted" }).distinct("_id");
      query.user = { $in: deletedIds };
      query.status = { $in: RENTER_STATUS_GROUPS.all };
    } else {
      const group = RENTER_STATUS_GROUPS[status || "all"];
      query.status = group ? { $in: group } : status;
    }

    const serviceType = req.query.service_type || req.query.service;
    if (serviceType && serviceType !== "all") {
      const st = String(serviceType).toLowerCase();
      if (st.includes("tree")) {
        query.service_type = { $regex: /tree/i };
      } else if (st.includes("junk")) {
        query.service_type = { $regex: /junk/i };
      } else if (st.includes("porta")) {
        query.service_type = { $regex: /porta/i };
      } else if (st.includes("dump") || st.includes("dumb")) {
        query.$or = [
          { service_type: { $regex: /dump|dumb/i } },
          { service_type: null },
          { service_type: { $exists: false } },
        ];
      }
    }

    // console.log(query, "query");
    const orders = await orderService.renteeOrder(
      query,
      parseInt(page),
      parseInt(limit),
      PRICING_ROLES.OWNER,
    );
    res.status(200).json({
      success: true,
      message: "Orders fetched successfully",
      data: orders,
    });
  } catch (error) {
    next(error);
  }
};

export const fetchrequestOrderRentee = async (req, res, next) => {
  try {
    const userId = req.user._id;
    const { page, limit, status } = req.query;
    let query = {};
    if (status) {
      query.status = status;
    } else {
      query.status = "pending";
    }
    if (req.user?.company) {
      query.$or = [{ user: userId }, { company: req.user.company }];
    } else {
      query.user = userId;
    }
    const orders = await orderService.fetchrequestOrderRentee(
      query,
      parseInt(page),
      parseInt(limit),
    );
    res.status(200).json(orders);
  } catch (error) {
    next(error);
  }
};

export const getRenteeOrderById = async (req, res, next) => {
  try {
    const userId = req.user._id;
    const orderId = req.params.id;
    const order = await toCustomerOrderViewOne(
      await orderService.getSingleOrder(orderId, userId, PRICING_ROLES.CUSTOMER),
      userId,
    );
    res.status(200).json({
      success: true,
      message: "Order fetched successfully",
      data: order,
      order: order,
    });
  } catch (error) {
    next(error);
  }
};

export const deleteRenterOrder = async (req, res, next) => {
  try {
    const userId = req.user._id;
    const requestId = req.params.id;
    const result = await orderService.deleteUserOrder(requestId, userId);
    res.status(200).json({
      success: true,
      message: "Request cancelled successfully",
      paymentStatus: result.paymentStatus,
      data: result.order,
    });
  } catch (error) {
    next(error);
  }
};

export const checkRate = async (req, res, next) => {
  try {
    const userId = req.user._id;

    const check = await orderService.checkRate(userId);
    res.status(200).json({
      success: Boolean(check),
      message: check ? "Rate checked successfully" : "No pending ratings",
      data: check ? { ...check, order: check, success: true } : null,
      order: check || null,
    });
  } catch (error) {
    next(error);
  }
};

export const adminOrder = async (req, res, next) => {
  try {
    const { page = 1, limit = 10, status, customerId, ownerId, search } = req.query;
    let query = {};
    if (status === "deleted") {
      // Orders → Deleted tab: soft-deleted orders only.
      query.isDeleted = true;
    } else if (status === "payment_attention") {
      // Orders → "Payment attention": overage hold renewal failed / needs 3DS.
      query["paymentAttention.active"] = true;
    } else if (status) {
      query.status = status;
    }

    if (customerId) {
      query.user = customerId;
    }
    if (ownerId) {
      query.to_id = ownerId;
    }
    if (req.query.commercial === "true") {
      query.company = { $exists: true, $ne: null };
    }
    if (search && String(search).trim()) {
      const trimmedSearch = String(search).trim();
      const escapedSearch = trimmedSearch.replace(/[-[\]{}()*+?.,\\^$|#\s]/g, "\\$&");
      const searchRegex = new RegExp(escapedSearch, "i");

      const matchingUsers = await User.find({
        $or: [
          { name: searchRegex },
          { email: searchRegex },
          { phone: searchRegex },
          { comp_name: searchRegex },
        ],
      })
        .select("_id")
        .limit(50)
        .lean();

      const matchingUserIds = matchingUsers.map((u) => u._id);

      const searchConditions = [
        { user: { $in: matchingUserIds } },
        { to_id: { $in: matchingUserIds } },
        { orderNumber: searchRegex },
      ];

      // Robust merge for search conditions with existing query
      if (Object.keys(query).length > 0) {
        query = { $and: [query, { $or: searchConditions }] };
      } else {
        query = { $or: searchConditions };
      }
    }
    const orders = await orderService.renteeOrder(
      query,
      parseInt(page) || 1,
      parseInt(limit) || 10,
      PRICING_ROLES.ADMIN,
    );

    // One customer's / provider's page: real per-status counts from the
    // orders themselves (the stored user counters are only kept for providers).
    let statusCounts;
    if (customerId || ownerId) {
      const base = {};
      if (customerId && mongoose.isValidObjectId(customerId)) {
        base.user = new mongoose.Types.ObjectId(String(customerId));
      }
      if (ownerId && mongoose.isValidObjectId(ownerId)) {
        base.to_id = new mongoose.Types.ObjectId(String(ownerId));
      }
      if (Object.keys(base).length > 0) {
        const rows = await Order.aggregate([
          { $match: base },
          { $group: { _id: "$status", n: { $sum: 1 } } },
        ]);
        statusCounts = { total: 0 };
        for (const r of rows) {
          statusCounts[String(r._id || "unknown")] = r.n;
          statusCounts.total += r.n;
        }
      }
    }

    res.status(200).json({
      success: true,
      message: "Orders fetched successfully",
      data: statusCounts ? { ...orders, statusCounts } : orders,
    });
  } catch (error) {
    next(error);
  }
};

export const adminCancelRequestUpdate = async (req, res, next) => {
  try {
    const { status } = req.body;
    const orderId = req.params.id;
    const updatedSession = await orderService.adminCancelRequestUpdate(
      orderId,
      status,
      req.user._id,
    );
    res.status(200).json({
      success: true,
      message: "Request updated successfully",
      data: updatedSession,
    });
  } catch (error) {
    next(error);
  }
};

export const adminRefunedRequestUpdate = async (req, res, next) => {
  try {
    const orderId = req.params.id;
    const updatedSession = await orderService.adminRefunedRequestUpdate(
      orderId,
      req.user._id,
    );
    res.status(200).json({
      success: true,
      message: "Request updated successfully",
      data: updatedSession,
    });
  } catch (error) {
    next(error);
  }
};

export const adminTransferRequestUpdate = async (req, res, next) => {
  try {
    const orderId = req.params.id;
    const updatedSession = await orderService.adminTransferRequestUpdate(
      orderId,
      req.user._id,
    );
    res.status(200).json({
      success: true,
      message: "Request updated successfully",
      data: updatedSession,
    });
  } catch (error) {
    next(error);
  }
};

export const getOrderLiveLocation = async (req, res, next) => {
  try {
    const orderId = req.params.id;
    const location = await orderService.getOrderLiveLocation(
      orderId,
      req.user._id,
    );
    res.status(200).json({
      success: true,
      message: "Order live location fetched successfully",
      data: location,
    });
  } catch (error) {
    next(error);
  }
};

export const getOrderTimeline = async (req, res, next) => {
  try {
    const orderId = req.params.id;
    // Only the customer, the provider or an admin may read an order's timeline.
    const callerId = String(req.user?._id || "");
    const isAdminCaller = ["admin", "superadmin"].includes(req.user?.role);
    if (!isAdminCaller) {
      const target = mongoose.isValidObjectId(orderId)
        ? await Order.findById(orderId).select("user to_id").lean()
        : null;
      const onOrder =
        target &&
        callerId &&
        (String(target.user) === callerId || String(target.to_id) === callerId);
      if (!onOrder) {
        return res.status(404).json({ success: false, message: "Order not found" });
      }
    }
    // Renter endpoint = owner/operator view; rentee endpoint = customer view.
    const url = req.originalUrl || "";
    const role = url.includes("/renter/")
      ? "operator"
      : url.includes("/rentee/")
        ? "customer"
        : "admin";
    const orderTimeline = await orderService.getOrderTimeline(orderId, role);
    res.status(200).json({
      success: true,
      message: "Order timeline fetched successfully",
      data: orderTimeline,
    });
  } catch (error) {
    next(error);
  }
};

export const adminDeleteOrder = async (req, res, next) => {
  try {
    const orderId = req.params.id;
    const updatedSession = await orderService.deleteAdminOrder(orderId, req.user?._id || null);
    res.status(200).json({
      success: true,
      message: "Order deleted successfully",
      data: updatedSession,
    });
  } catch (error) {
    next(error);
  }
};

export const recordOrderWeight = async (req, res, next) => {
  try {
    const { recordOrderWeight: recordWeight } =
      await import("../company/commercialService.js");
    const result = await recordWeight(
      req.user._id,
      req.params.id,
      req.body.actualWeight ?? req.body.weight,
      req.body.scaleSlipImage ?? req.body.slipImage ?? req.body.image,
    );
    res.status(200).json({
      success: true,
      message: "Weight recorded successfully",
      data: result,
    });
  } catch (error) {
    next(error);
  }
};

export const addOrderSurchargeController = async (req, res, next) => {
  try {
    const { addOrderSurcharge } =
      await import("../company/commercialService.js");
    const result = await addOrderSurcharge(
      req.user._id,
      req.params.id,
      {
        type: req.body.type,
        title: req.body.title,
        description: req.body.description,
        amount: req.body.amount,
        images: req.body.images,
      },
    );
    res.status(200).json({
      success: true,
      message: "Surcharge added and billed successfully",
      data: result,
    });
  } catch (error) {
    next(error);
  }
};

export const updateSwapStatusRenter = async (req, res, next) => {
  try {
    const { updateSwapStatus } =
      await import("../company/commercialService.js");
    const order = await updateSwapStatus(
      req.user._id,
      req.params.id,
      req.body.status,
      { role: "operator" },
    );
    res.status(200).json({
      success: true,
      message: "Swap status updated",
      data: order,
    });
  } catch (error) {
    next(error);
  }
};

export const getAdminManualReviewRequest = async (req, res, next) => {
  try {
    const { page, limit } = req.query;
    let query = {
      userId: req.user._id,
      userAcceptedStatus: "pending",
      status: { $ne: "deleted" },
    };

    if (req.query.status) {
      query.status = req.query.status;
    }

    if (req.query.service_type) {
      query.service_type = req.query.service_type;
    }

    const adminManualReviewRequests =
      await orderService.getAdminManualReviewRequest(query, { page, limit });
    res.status(200).json({
      success: true,
      message: "Admin manual review requests fetched successfully",
      data: adminManualReviewRequests,
    });
  } catch (error) {
    next(error);
  }
};

export const updateAdminManualReviewRequest = async (req, res, next) => {
  try {
    const updatedSession = await orderService.udpateAdminManualReviewRequest(
      req.params.id,
      req.body,
    );
    res.status(200).json({
      success: true,
      message: "Admin manual review request updated successfully",
      data: updatedSession,
    });
  } catch (error) {
    next(error);
  }
};

export const getAdminCalendarOrders = async (req, res, next) => {
  try {
    const { startDate, endDate, service_type, status, providerId, customerId, driverId } = req.query;

    const calendarData = await orderService.getAdminCalendarOrders({
      startDate,
      endDate,
      service_type,
      status,
      providerId,
      customerId,
      driverId,
    });

    res.status(200).json({
      success: true,
      message: "Admin calendar orders fetched successfully",
      data: calendarData,
    });
  } catch (error) {
    next(error);
  }
};

export const getRenterCalendarOrders = async (req, res, next) => {
  try {
    const userId = req.user._id;
    const { startDate, endDate, service_type, status, driverId } = req.query;

    const calendarData = await orderService.getRenterCalendarOrders({
      userId,
      startDate,
      endDate,
      service_type,
      status,
      driverId,
    });

    res.status(200).json({
      success: true,
      message: "Calendar orders fetched successfully",
      data: calendarData,
    });
  } catch (error) {
    next(error);
  }
};

export const getRenterReportsAnalytics = async (req, res, next) => {
  try {
    const userId = req.user._id;
    const { timeRange, startDate, endDate } = req.query;

    const analyticsData = await orderService.getRenterReportsAnalytics({
      userId,
      timeRange,
      startDate,
      endDate,
    });

    res.status(200).json({
      success: true,
      message: "Reports analytics fetched successfully",
      data: analyticsData,
    });
  } catch (error) {
    next(error);
  }
};

export const getRenterCustomersDirectory = async (req, res, next) => {
  try {
    const userId = req.user._id;
    const { search, tab, limit, page } = req.query;

    const data = await orderService.getRenterCustomersDirectory({
      userId,
      search,
      tab,
      limit,
      page,
    });

    res.status(200).json({
      success: true,
      message: "Customer directory fetched successfully",
      data,
    });
  } catch (error) {
    next(error);
  }
};

export const getRenterCustomerDetail = async (req, res, next) => {
  try {
    const userId = req.user._id;
    const { customerId } = req.params;

    const data = await orderService.getRenterCustomerDetail({
      userId,
      customerId,
    });

    res.status(200).json({
      success: true,
      message: "Customer details fetched successfully",
      data,
    });
  } catch (error) {
    next(error);
  }
};

export const sendRenterCrmFollowupController = async (req, res, next) => {
  try {
    const providerId = req.user._id;
    const { customerId, message, channel } = req.body;

    const data = await orderService.sendRenterCrmFollowup({
      providerId,
      customerId,
      message,
      channel,
    });

    res.status(200).json({
      success: true,
      message: "Follow-up pitch sent successfully via all active channels",
      data,
    });
  } catch (error) {
    next(error);
  }
};

export const checkRenterCustomerExistsController = async (req, res, next) => {
  try {
    const providerId = req.user?._id || null;
    const { phone, email } = req.body || req.query;
    const result = await orderService.checkCustomerExists({ phone, email, providerId });
    res.status(200).json({
      success: true,
      data: result,
    });
  } catch (error) {
    next(error);
  }
};

export const createRenterCustomerController = async (req, res, next) => {
  try {
    const providerId = req.user._id;
    const {
      name,
      email,
      phone,
      comp_name,
      address,
      city,
      state,
      zip,
      notes,
      sendNotification,
    } = req.body;

    const customer = await orderService.createRenterCustomer({
      providerId,
      name,
      email,
      phone,
      comp_name,
      address,
      city,
      state,
      zip,
      notes,
      sendNotification: sendNotification !== false,
    });

    res.status(201).json({
      success: true,
      message: "Customer account created successfully and welcome details sent.",
      data: customer,
    });
  } catch (error) {
    next(error);
  }
};

export const addRenterCustomerController = async (req, res, next) => {
  try {
    const providerId = req.user._id;
    const { customerId, source, notes } = req.body || {};

    const customer = await orderService.addRenterCustomer({
      providerId,
      customerId,
      source,
      notes,
    });

    res.status(200).json({
      success: true,
      message: "Customer added to your directory.",
      data: customer,
    });
  } catch (error) {
    next(error);
  }
};

export const markReadyToPickup = async (req, res, next) => {
  try {
    const { orderId, requestType, requestedByName, requestedByRole, notes } = req.body;
    const result = await orderService.markOrderReadyToPickup({
      orderId: orderId || req.params.id,
      userId: req.user._id,
      user: req.user,
      requestType,
      requestedByName,
      requestedByRole,
      notes,
    });
    res.status(200).json({
      success: true,
      message: "Order marked ready for pickup successfully",
      data: result,
    });
  } catch (error) {
    next(error);
  }
};

export const emailOrderInvoiceController = async (req, res, next) => {
  try {
    const { id } = req.params;
    const { recipientEmail, invoiceUrl, docType = "invoice", subject, message } = req.body;

    const order = await Order.findById(id).populate("user company to_id");
    if (!order) {
      return res.status(404).json({ success: false, message: "Order not found" });
    }

    const toEmail = recipientEmail || order.company?.email || order.user?.email;
    if (!toEmail) {
      return res.status(400).json({ success: false, message: "Customer email not found on order." });
    }

    const orderRef = order.orderNumber || `#ORD-${String(order._id).slice(-6).toUpperCase()}`;
    const emailSubject =
      subject || `Official ${docType === "receipt" ? "Receipt" : "Invoice"} for Order ${orderRef} - Bins & Dumpsters`;

    const htmlContent = `
      <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; max-width: 600px; margin: 0 auto; background: #ffffff; border-radius: 16px; border: 1px solid #e2e8f0; overflow: hidden;">
        <div style="background: #11ba41; padding: 24px 30px; text-align: center; color: #ffffff;">
          <h1 style="margin: 0; font-size: 22px; font-weight: 800; letter-spacing: -0.5px;">Bins & Dumpsters Commercial Network</h1>
          <p style="margin: 6px 0 0 0; font-size: 13px; opacity: 0.95;">Official ${docType === "receipt" ? "Payment Receipt" : "Commercial Tax Invoice"}</p>
        </div>
        <div style="padding: 30px 32px; color: #0f172a;">
          <p style="font-size: 15px; font-weight: 600; margin: 0 0 16px 0;">Hello ${order.company?.companyName || order.user?.name || "Valued Customer"},</p>
          <p style="font-size: 13px; color: #475569; line-height: 1.6; margin: 0 0 20px 0;">
            Please find your official ${docType === "receipt" ? "payment receipt" : "tax invoice"} for order <strong>${orderRef}</strong>.
            ${message ? `<br><br><em>Note: ${message}</em>` : ""}
          </p>

          <div style="background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 12px; padding: 18px 20px; margin-bottom: 24px;">
            <table style="width: 100%; border-collapse: collapse; font-size: 13px;">
              <tr>
                <td style="color: #64748b; padding: 4px 0;">Order Reference:</td>
                <td style="text-align: right; font-weight: 700; color: #0f172a;">${orderRef}</td>
              </tr>
              <tr>
                <td style="color: #64748b; padding: 4px 0;">Service Type:</td>
                <td style="text-align: right; font-weight: 600; color: #0f172a;">${order.service_type || "Dumpster Rental"}</td>
              </tr>
              <tr>
                <td style="color: #64748b; padding: 4px 0;">Delivery Address:</td>
                <td style="text-align: right; font-weight: 600; color: #0f172a;">${order.address || "—"}</td>
              </tr>
              <tr style="border-top: 1px solid #cbd5e1;">
                <td style="padding: 10px 0 4px 0; font-weight: 800; font-size: 15px; color: #0f172a;">Total Amount:</td>
                <td style="padding: 10px 0 4px 0; text-align: right; font-weight: 800; font-size: 16px; color: #11ba41;">$${(Number(order.price) || 0).toFixed(2)}</td>
              </tr>
            </table>
          </div>

          ${
            invoiceUrl
              ? `
          <div style="text-align: center; margin: 28px 0 20px 0;">
            <a href="${invoiceUrl}" target="_blank" style="background: #11ba41; color: #ffffff; padding: 12px 28px; border-radius: 10px; font-weight: 700; font-size: 13px; text-decoration: none; display: inline-block; box-shadow: 0 2px 8px rgba(17,186,65,0.25);">
              View & Download Full Invoice →
            </a>
          </div>
          <p style="font-size: 11px; color: #94a3b8; text-align: center; margin: 0 0 16px 0;">
            Link: <a href="${invoiceUrl}" style="color: #11ba41; word-break: break-all;">${invoiceUrl}</a>
          </p>
          `
              : ""
          }

          <p style="font-size: 12px; color: #64748b; border-top: 1px solid #e2e8f0; padding-top: 16px; margin-top: 24px; text-align: center;">
            Thank you for choosing Bins & Dumpsters for your waste management and equipment rental needs.
          </p>
        </div>
      </div>
    `;

    const emailRes = await sendEmail({
      to: toEmail,
      subject: emailSubject,
      text: `Your ${docType} for Order ${orderRef}: Total $${(Number(order.price) || 0).toFixed(2)}. View invoice: ${invoiceUrl || "in portal"}`,
      html: htmlContent,
    });

    if (emailRes?.success === false) {
      return res.status(500).json({
        success: false,
        message: `Failed to send email: ${emailRes.error || "Server error"}`,
      });
    }

    return res.status(200).json({
      success: true,
      message: `Invoice successfully emailed to ${toEmail}!`,
      data: { recipientEmail: toEmail, invoiceUrl },
    });
  } catch (error) {
    next(error);
  }
};

export const sendTransactionInvoiceController = async (req, res, next) => {
  try {
    const {
      transactionId,
      orderId,
      invoiceImageUrl,
      invoiceNumber,
      recipientEmail,
      recipientPhone,
      customerName = 'Valued Customer',
      amount = '$0.00',
      type = 'debit',
      reason = 'Payment Settlement',
    } = req.body;

    const providerId = req.user?._id;
    const provider = await User.findById(providerId);
    const providerName = provider?.comp_name || provider?.name || "BINS Hauler";

    // Find order if orderId provided
    let order = null;
    let customer = null;
    if (orderId && mongoose.Types.ObjectId.isValid(orderId)) {
      order = await Order.findById(orderId).populate("user company to_id");
      if (order?.user) customer = order.user;
    }

    const targetEmail = recipientEmail || customer?.email || order?.company?.email;
    const targetPhone = recipientPhone || customer?.phone || order?.company?.phone;
    const targetUserId = customer?._id?.toString() || (order?.user?._id ? order.user._id.toString() : null);

    const orderRef = order?.orderNumber || (invoiceNumber ? invoiceNumber : `#TXN-${String(transactionId || '').slice(-6).toUpperCase()}`);
    const results = {
      email: false,
      sms: false,
      inApp: false,
      chat: false,
    };

    // 1. EMAIL with embedded invoice image
    if (targetEmail) {
      try {
        const emailSubject = `Official Payment Receipt & Invoice (${orderRef}) - Bins & Dumpsters`;
        const emailHtml = `
          <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; max-width: 640px; margin: 0 auto; background: #ffffff; border-radius: 16px; border: 1px solid #e2e8f0; overflow: hidden;">
            <div style="background: #0f172a; padding: 24px 30px; text-align: center; color: #ffffff;">
              <h1 style="margin: 0; font-size: 22px; font-weight: 800; letter-spacing: -0.5px; color: #11ba41;">Bins & Dumpsters Commercial Network</h1>
              <p style="margin: 6px 0 0 0; font-size: 13px; color: #94a3b8;">Official Payment Receipt & Statement</p>
            </div>
            <div style="padding: 24px 28px; color: #0f172a;">
              <p style="font-size: 15px; font-weight: 700; margin: 0 0 10px 0;">Hello ${customerName},</p>
              <p style="font-size: 13px; color: #475569; line-height: 1.5; margin: 0 0 20px 0;">
                Please find your official payment invoice & receipt for transaction <strong>${orderRef}</strong>.
              </p>

              ${invoiceImageUrl ? `
                <div style="margin: 20px 0; text-align: center;">
                  <img src="${invoiceImageUrl}" alt="Invoice Receipt" style="width: 100%; max-width: 600px; border-radius: 12px; border: 1px solid #e2e8f0; box-shadow: 0 4px 12px rgba(0,0,0,0.06);" />
                </div>
                <div style="text-align: center; margin: 18px 0 24px 0;">
                  <a href="${invoiceImageUrl}" target="_blank" style="background: #11ba41; color: #ffffff; padding: 12px 28px; border-radius: 10px; font-weight: 700; font-size: 13px; text-decoration: none; display: inline-block;">
                    View & Download High-Resolution Receipt →
                  </a>
                </div>
              ` : ''}

              <div style="background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 12px; padding: 16px 20px; font-size: 13px; margin-bottom: 20px;">
                <div style="display: flex; justify-content: space-between; margin-bottom: 6px;">
                  <span style="color: #64748b;">Invoice Reference:</span>
                  <span style="font-weight: 700;">${orderRef}</span>
                </div>
                <div style="display: flex; justify-content: space-between; margin-bottom: 6px;">
                  <span style="color: #64748b;">Charge Description:</span>
                  <span style="font-weight: 600;">${reason}</span>
                </div>
                <div style="display: flex; justify-content: space-between; margin-bottom: 6px;">
                  <span style="color: #64748b;">Transaction Type:</span>
                  <span style="font-weight: 600; text-transform: uppercase;">${type}</span>
                </div>
                <div style="display: flex; justify-content: space-between; border-top: 1px solid #e2e8f0; padding-top: 8px; font-size: 15px; font-weight: 800;">
                  <span>Amount:</span>
                  <span style="color: #11ba41;">${amount}</span>
                </div>
              </div>

              <p style="font-size: 12px; color: #94a3b8; border-top: 1px solid #f1f5f9; padding-top: 14px; text-align: center;">
                Generated by ${providerName} via Bins & Dumpsters Platform.
              </p>
            </div>
          </div>
        `;

        await sendEmail({
          to: targetEmail,
          subject: emailSubject,
          text: `Official Receipt for Order ${orderRef}: ${amount} (${reason}). View: ${invoiceImageUrl || 'in portal'}`,
          html: emailHtml,
        });
        results.email = true;
      } catch (err) {
        logger.error("sendTransactionInvoiceController: Email error", err);
      }
    }

    // 2. IN-APP & PUSH NOTIFICATION
    if (targetUserId) {
      try {
        const { sendNotification } = await import("../../utils/notifications.js");
        const fcmToken = customer?.fcmtoken || "";
        await sendNotification({
          user: providerId.toString(),
          to_id: targetUserId,
          type: "invoice",
          title: `Official Invoice & Receipt #${orderRef}`,
          description: `Your payment receipt for ${amount} (${reason}) has been issued.`,
          fcmtoken: fcmToken,
          isImportant: true,
          order: orderId || undefined,
          metadata: {
            action: "view_invoice",
            imageUrl: invoiceImageUrl,
            orderRef,
            amount,
          },
        });
        results.inApp = true;
      } catch (err) {
        logger.error("sendTransactionInvoiceController: Notification error", err);
      }
    }

    // 3. SMS (Twilio)
    if (targetPhone) {
      try {
        const { sendSMS: sendSMSDynamic } = await import("../../utils/sendSMS.js");
        const smsBody = `Bins & Dumpsters: Official Invoice #${orderRef} for ${amount} (${reason}) has been issued. View receipt: ${invoiceImageUrl || 'in your account'}`;
        await sendSMSDynamic({
          to: targetPhone,
          body: smsBody,
          type: "invoice",
          metadata: { orderId: orderRef, reason, amount },
        });
        results.sms = true;
      } catch (err) {
        logger.error("sendTransactionInvoiceController: SMS error", err);
      }
    }

    // 4. WEBSITE CHAT MESSAGE
    if (targetUserId) {
      try {
        const Conversation = (await import("../../models/Conversation.js")).default;
        const Message = (await import("../../models/Message.js")).default;
        const { io } = await import("../../socket/socket.js");

        const providerObjectId = new mongoose.Types.ObjectId(providerId);
        const customerObjectId = new mongoose.Types.ObjectId(targetUserId);

        let conversation = await Conversation.findOne({
          participants: { $all: [providerObjectId, customerObjectId] },
        });

        if (!conversation) {
          conversation = new Conversation({
            participants: [providerObjectId, customerObjectId],
            status: "active",
            lastActivity: new Date(),
          });
          await conversation.save();
        }

        const chatText = `📄 Official Invoice & Payment Receipt #${orderRef}\nAmount: ${amount}\nReason: ${reason}${invoiceImageUrl ? `\nReceipt Image: ${invoiceImageUrl}` : ''}`;
        const messageDoc = new Message({
          senderId: providerObjectId,
          receiverId: customerObjectId,
          conversationId: conversation._id,
          type: "text",
          content: chatText,
          timestamp: new Date(),
          status: "sent",
          deliveryStatus: {
            sent: true,
            delivered: false,
            read: false,
            sentAt: new Date(),
          },
        });
        await messageDoc.save();

        conversation.messages.push(messageDoc._id);
        conversation.lastMessage = messageDoc._id;
        conversation.lastActivity = new Date();
        await conversation.save();

        if (io) {
          io.to(`user_${customerObjectId.toString()}`).emit("new:message", {
            conversationId: conversation._id,
            message: messageDoc,
          });
        }
        results.chat = true;
      } catch (err) {
        logger.error("sendTransactionInvoiceController: Chat error", err);
      }
    }

    return res.status(200).json({
      success: true,
      message: "Invoice successfully sent via Email, In-App Alert, SMS & Website Chat!",
      data: results,
    });
  } catch (error) {
    next(error);
  }
};

export const sendDispatchAlertController = async (req, res, next) => {
  try {
    const { id } = req.params;
    const {
      alertType = "driver_on_way",
      customMessage = "",
      title = "",
      sendSms = true,
      sendPush = true,
      actionLink = "",
    } = req.body;

    const order = await Order.findById(id).populate("user company to_id");
    if (!order) {
      return res.status(404).json({ success: false, message: "Order not found" });
    }

    const { sendDispatchAlertToCustomer } = await import(
      "../../utils/dispatchAlertService.js"
    );
    const result = await sendDispatchAlertToCustomer({
      order,
      alertType,
      customMessage,
      title,
      sendSms,
      sendPush,
      actionLink,
      senderId: req.user?._id?.toString(),
    });

    res.status(200).json({
      success: true,
      message: "Dispatch notification successfully dispatched to customer!",
      data: result,
    });
  } catch (error) {
    next(error);
  }
};

export const getAdminOrderById = async (req, res, next) => {
  try {
    const { id } = req.params;
    const mongoose = (await import("mongoose")).default;
    const isValidObjectId = mongoose.Types.ObjectId.isValid(id);

    const query = isValidObjectId
      ? { $or: [{ _id: id }, { order_id: id }] }
      : { order_id: id };

    // Admin can open deleted orders too (Orders → Deleted tab).
    const order = await Order.findOne(query)
      .setOptions({ withDeleted: true })
      .populate([
        "user",
        "dumbster",
        "dustbin",
        "portaPotty",
        "treeRemoval",
        "junkRemoval",
        "company",
        "jobSite",
        "to_id",
        {
          path: "userIds",
          select:
            "name comp_name email phone profilePicture rating total_reviews location address fcmtoken role",
        },
        {
          path: "rejected_by",
          select:
            "name comp_name email phone profilePicture rating total_reviews",
        },
        {
          path: "accepted_by",
          select:
            "name comp_name email phone profilePicture rating total_reviews",
        },
        {
          path: "assignOrder",
          populate: {
            path: "subUserDetail",
          },
        },
        {
          path: "builderOffer",
        },
      ])
      .lean();

    if (!order) {
      return res.status(404).json({
        success: false,
        message: "Order not found",
      });
    }

    res.status(200).json({
      success: true,
      message: "Order fetched successfully",
      data: order,
      order,
    });
  } catch (error) {
    next(error);
  }
};

// Provider asks the customer to review a completed job: SMS with a review link.
export const sendReviewRequestController = async (req, res, next) => {
  try {
    const order = await Order.findById(req.params.id).populate("user", "name phone");
    if (!order || String(order.to_id) !== String(req.user._id)) {
      return res.status(404).json({ success: false, message: "Job not found" });
    }
    if (order.status !== "completed") {
      return res.status(400).json({ success: false, message: "Reviews can only be requested for completed jobs" });
    }
    const phone = order.user?.phone;
    if (!phone) {
      return res.status(400).json({ success: false, message: "The customer has no phone number on file" });
    }
    const base = (process.env.FRONTEND_URL || "https://binsapp.ai").replace(/\/$/, "");
    const link = `${base}/rentee/orders?status=completed&orderId=${order._id}`;
    const providerName = req.user.comp_name || req.user.name || "your provider";
    const firstName = String(order.user?.name || "").split(" ")[0] || "there";
    const body = `Hi ${firstName}, thanks for choosing ${providerName}! How did we do? Please leave a quick review: ${link}`;
    const result = await sendSMS({ to: phone, body, type: "review_request", metadata: { orderId: String(order._id) } });
    if (!result?.success) {
      return res.status(502).json({ success: false, message: result?.message || "Could not send the SMS" });
    }
    res.status(200).json({ success: true, message: "Review request sent to the customer" });
  } catch (error) {
    next(error);
  }
};
