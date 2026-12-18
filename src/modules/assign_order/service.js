import {
  NotFoundError,
  UnauthorizedError,
  BadRequestError,
  ForbiddenError,
} from "../../utils/apiError.js";
import { AssignOrder, SubUserDetail } from "../../models/AssignOrder.js";
import { sendNotification } from "../../utils/notifications.js";
import Support from "../../models/Support.js";
import { generateAccessToken } from "../../utils/Generator.js";
import logger from "../../config/logger.js";
import { connectedUsers, io } from "../../socket/socket.js";
import Order from "../../models/Order.js";
import User from "../../models/User.js";
import twilio from "twilio";
import Dustbin from "../../models/Dustbin.js";
import JunkRemoval from "../../models/JunkRemoval.js";
import TreeRemoval from "../../models/TreeRemoval.js";
import Stripe from "stripe";
import config from "../../config/env.js";
import { sendOrderEmailToUser } from "../../utils/emailservice.js";
import TransactionModel from "../../models/Transaction.js";
import OrderTimeline from "../../models/OrderTimeline.js";
import { computeSplit, captureHold } from "../../utils/paymentHold.js";
import {
  requiresCompletionChoice,
  validateCompletionChoice,
  settleOverageHold,
} from "../../utils/overageHold.js";
import { notifyCommercialParties } from "../../utils/commercialNotify.js";
import orderMessages, { timelineEntry } from "../../utils/orderMessages.js";
import {
  buttonTemplate,
  orderAssignedDriverTemplate,
} from "../../utils/emailTemplate.js";
import {
  formatAssignOrderDetailsResponse,
  formatAssignOrderList,
  formatOrderPayload,
  PRICING_ROLES,
} from "../../utils/orderPricing.js";
import { sendEmail } from "../../utils/emailHelper.js";
import mongoose from "mongoose";
import {
  DRIVER_CUSTOMER_FIELDS,
  DRIVER_PROVIDER_FIELDS,
  driverSafeOrder,
  forCustomerSocket,
  forProviderSocket,
} from "../../utils/publicUserFields.js";
import jwt from "jsonwebtoken";
import {
  recordPayoutFailure,
  sendProviderPayout,
} from "../../utils/providerPayout.js";

const PICKUP_NEEDS_DELIVERY = new Set(["Dumbster", "Porta Potty"]);

// Who-sees-what of a User record lives in utils/publicUserFields.js.
// The driver's own record as returned by the public driver-link endpoint.
const DRIVER_SELF_FIELDS = "name phone email avatar status operator";

// A new portal session is logged when the driver opens a link from a new
// device/network, or after 30 min without opening one. Re-opens inside that
// window (the mobile app re-exchanges the token on every refresh) only move
// lastSeenAt, so the history shows real sessions, not every refresh.
const DRIVER_SESSION_GAP_MS = 30 * 60 * 1000;

/** "Chrome on Android" style label from a User-Agent string. */
/** Order service_type as shown to people (DB stores the old spelling "dumbster"). */
function serviceLabel(type) {
  const t = String(type || "").trim();
  if (!t || /^dumbster$/i.test(t) || /^dumpster$/i.test(t)) return "Dumpster";
  return t;
}

function describeUserAgent(ua) {
  const s = String(ua || "");
  if (!s) return null;
  let os = "";
  if (/iPhone/i.test(s)) os = "iPhone";
  else if (/iPad/i.test(s)) os = "iPad";
  else if (/Android/i.test(s)) os = "Android";
  else if (/Windows/i.test(s)) os = "Windows";
  else if (/Mac OS X|Macintosh/i.test(s)) os = "Mac";
  else if (/Linux/i.test(s)) os = "Linux";
  let app = "Browser";
  if (/okhttp|Expo|CFNetwork|Dalvik/i.test(s)) app = "BINS app";
  else if (/Edg\//i.test(s)) app = "Edge";
  else if (/OPR\/|Opera/i.test(s)) app = "Opera";
  else if (/SamsungBrowser/i.test(s)) app = "Samsung Internet";
  else if (/CriOS|Chrome\//i.test(s)) app = "Chrome";
  else if (/FxiOS|Firefox\//i.test(s)) app = "Firefox";
  else if (/Safari\//i.test(s)) app = "Safari";
  if (!os) return app === "Browser" ? "Unknown device" : app;
  return `${app} on ${os}`;
}

/** Show only the network part of an IP (203.0.113.x) — enough to spot a new place. */
function maskIp(ip) {
  const s = String(ip || "").replace(/^::ffff:/, "");
  if (!s) return "";
  if (/^\d+\.\d+\.\d+\.\d+$/.test(s)) return s.split(".").slice(0, 3).join(".") + ".x";
  if (s.includes(":")) return s.split(":").slice(0, 3).join(":") + ":…";
  return s;
}
const DRIVER_LOGIN_HISTORY_MAX = 30;

async function recordDriverPortalLogin(subUserId, { ip = "", userAgent = "", assignOrder = null, orderId = null } = {}) {
  const now = new Date();
  const ipStr = String(ip || "").slice(0, 64);
  const uaStr = String(userAgent || "").slice(0, 400);
  const current = await SubUserDetail.findById(subUserId)
    .select({ loginHistory: { $slice: 1 } })
    .lean();
  const last = current?.loginHistory?.[0];
  const sameSession =
    last &&
    last.ip === ipStr &&
    last.userAgent === uaStr &&
    now - new Date(last.lastSeenAt || last.at) < DRIVER_SESSION_GAP_MS;

  if (sameSession) {
    await SubUserDetail.updateOne(
      { _id: subUserId },
      {
        $set: {
          isLoggedIn: true,
          lastActiveAt: now,
          "loginHistory.0.lastSeenAt": now,
        },
      },
    );
    return;
  }
  await SubUserDetail.updateOne(
    { _id: subUserId },
    {
      $set: { isLoggedIn: true, lastLoginAt: now, lastActiveAt: now },
      $inc: { loginCount: 1 },
      $push: {
        loginHistory: {
          $each: [{ at: now, lastSeenAt: now, ip: ipStr, userAgent: uaStr, assignOrder, orderId }],
          $position: 0,
          $slice: DRIVER_LOGIN_HISTORY_MAX,
        },
      },
    },
  );
}
const DRIVER_ORDER_POPULATE = {
  path: "orderId",
  populate: [
    { path: "user", select: DRIVER_CUSTOMER_FIELDS },
    { path: "dumbster" },
    { path: "dustbin" },
  ],
};

/**
 * A driver step is allowed only for the order's provider or a driver with a
 * live assignment on that order, only while the order is accepted, and (for
 * dumpsters / porta potties) pickup steps only after delivery is done.
 */
async function assertDriverOrderAccess(actorId, orderId, { step = "delivery" } = {}) {
  if (!orderId || !mongoose.Types.ObjectId.isValid(String(orderId))) {
    throw new BadRequestError("A valid order ID is required");
  }
  const order = await Order.findById(orderId)
    .select("to_id status service_type deliveryWorkflow.status")
    .lean();
  if (!order) throw new NotFoundError("Order not found");

  const actor = String(actorId || "");
  const isProvider = actor && String(order.to_id) === actor;
  let allowed = isProvider;
  if (!allowed && actor) {
    allowed = Boolean(
      await AssignOrder.exists({
        orderId: order._id,
        subUserDetail: actor,
        status: { $nin: ["cancelled"] },
      }),
    );
  }
  if (!allowed) {
    throw new ForbiddenError("This job is not assigned to you.");
  }

  if (step !== "view" && order.status !== "accepted") {
    throw new BadRequestError(`This job is already ${order.status}.`);
  }
  if (
    step === "pickup" &&
    PICKUP_NEEDS_DELIVERY.has(order.service_type) &&
    order.deliveryWorkflow?.status !== "delivered"
  ) {
    throw new BadRequestError("Complete the delivery before starting the pickup.");
  }
  return order;
}

/** Driver link sessions last 24 hours; reopening the link issues a new token. */
const DRIVER_LINK_TOKEN_TTL_MS = 24 * 60 * 60 * 1000;
const accountSid = process.env.TWILIO_ACCOUNT_SID;
const authToken = process.env.TWILIO_AUTH_TOKEN;
const serviceSid = process.env.TWILIO_SERVICE_SID;
const client = twilio(accountSid, authToken);
const stripe = new Stripe(config.get("stripe.secretKey"));

function normalizeServiceType(serviceType) {
  const raw = String(serviceType || "Dumbster").trim();
  const aliases = {
    dumbster: "Dumbster",
    dumpster: "Dumbster",
    "porta potty": "Porta Potty",
    portapotty: "Porta Potty",
    "junk removal": "Junk Removal",
    junkremoval: "Junk Removal",
    "tree removal": "Tree Removal",
    treeremoval: "Tree Removal",
  };
  return aliases[raw.toLowerCase()] || raw;
}

class AssignOrderService {
  async createAssignOrder(assignBy, data) {
    try {
      const { subUserDetail, orderId } = data;
      const order = await Order.findOne({
        _id: orderId,
        to_id: assignBy,
      });
      const user = await User.findOne({ phone: subUserDetail.phone }).lean();
      // console.log(user);
      if (user) {
        throw new BadRequestError("Phone number already exists");
      }
      if (!order) {
        throw new NotFoundError("Order not found");
      }
      if (order.status !== "accepted") {
        throw new BadRequestError("Order is not accepted");
      }
      const findSubUser = await SubUserDetail.findOne({
        phone: subUserDetail.phone,
      });
      let subUser;
      if (findSubUser) {
        subUser = findSubUser;
        const CheckOder = await AssignOrder.findOne({
          subUserDetail: findSubUser._id,
          status: "assigned",
        });
        if (CheckOder) {
          throw new BadRequestError("Order already assigned to this sub user");
        }
      } else {
        subUser = await SubUserDetail.create(subUserDetail);
      }
      const assignOrder = await AssignOrder.create({
        subUserDetail: subUser._id,
        orderId: order._id,
        assignBy,
        status: "assigned",
      });
      order.assignOrder = assignOrder._id;
      await order.save();
      await OrderTimeline.create({
        order: order._id,
        orderDeatil: order,
        message: "Order assigned successfully!",
      });
      const assignLink = `https://api.binsapp.ai/assign-driver?token=${assignOrder._id}`;
      const driverName = subUserDetail.name || "Driver";

      if (subUser) {
        subUser.lastInviteSentAt = new Date();
        subUser.inviteSentCount = (subUser.inviteSentCount || 0) + 1;
        subUser.lastInviteLink = assignLink;
        await subUser.save();
      }

      Promise.all([
        this.sendMessage(
          `You've been assigned a new order. Tap the link below to view the details and start your route: ${assignLink}`,
          subUserDetail.phone,
        ),
        sendEmail({
          to: subUserDetail.email,
          subject: "New Order Assigned - BINS APP",
          html: orderAssignedDriverTemplate({
            assignLink,
            driverName,
            orderNumber: order._id?.toString()?.slice(-6)?.toUpperCase(),
            serviceType: order.service_type || "Bin Service",
            address: order.address || "",
            deliveryDate: order.start_date
              ? new Date(order.start_date).toLocaleDateString("en-US", {
                  month: "short",
                  day: "numeric",
                  year: "numeric",
                })
              : "",
          }),
        }),
      ]);
      return assignOrder;
    } catch (error) {
      logger.error(error);
      throw error;
    }
  }
  async getAssignOrder(_id, client = {}) {
    try {
      if (!_id || _id === "undefined" || _id === "null") {
        throw new BadRequestError("Assignment token is required");
      }

      let assignOrder = null;
      let driver = null;

      // 1. If valid Mongo ObjectId, try finding AssignOrder first
      if (mongoose.Types.ObjectId.isValid(_id)) {
        assignOrder = await AssignOrder.findOne({
          _id,
        }).populate([
          { path: "subUserDetail", select: DRIVER_SELF_FIELDS },
          DRIVER_ORDER_POPULATE,
          { path: "assignBy", select: DRIVER_PROVIDER_FIELDS },
        ]);

        // 2. If not an AssignOrder, check if _id is a driver (SubUserDetail)
        if (!assignOrder) {
          driver = await SubUserDetail.findById(_id)
            .select(DRIVER_SELF_FIELDS)
            .populate("operator", DRIVER_PROVIDER_FIELDS);
          if (driver) {
            // Find recent assignment for this driver
            assignOrder = await AssignOrder.findOne({
              subUserDetail: driver._id,
              status: { $nin: ["cancelled"] },
            })
              .populate([
                { path: "subUserDetail", select: DRIVER_SELF_FIELDS },
                DRIVER_ORDER_POPULATE,
                { path: "assignBy", select: DRIVER_PROVIDER_FIELDS },
              ])
              .sort({ createdAt: -1 });

            if (!assignOrder) {
              assignOrder = await AssignOrder.findOne({
                subUserDetail: driver._id,
              })
                .populate([
                  { path: "subUserDetail", select: DRIVER_SELF_FIELDS },
                  DRIVER_ORDER_POPULATE,
                  { path: "assignBy", select: DRIVER_PROVIDER_FIELDS },
                ])
                .sort({ createdAt: -1 });
            }
          }
        }
      } else {
        // Might be a raw JWT passed directly
        try {
          const decoded = jwt.verify(_id, config.get("jwtSecret"));
          if (decoded) {
            const rawSubUserId =
              decoded.subUserDetail?._id ||
              (typeof decoded.subUserDetail === "string" ? decoded.subUserDetail : null) ||
              decoded.subUserId ||
              decoded._id;
            if (rawSubUserId && mongoose.Types.ObjectId.isValid(rawSubUserId)) {
              driver = await SubUserDetail.findById(rawSubUserId)
                .select(DRIVER_SELF_FIELDS)
                .populate("operator", DRIVER_PROVIDER_FIELDS);
            }
          }
        } catch {
          // not a jwt
        }
      }

      if (!assignOrder && !driver) {
        throw new NotFoundError("Assign Order or Driver not found");
      }

      // Track driver portal access & login status
      const activeDriverDoc = assignOrder?.subUserDetail || driver;
      const subUserId = activeDriverDoc?._id || activeDriverDoc;
      try {
        if (assignOrder && !assignOrder.linkOpened) {
          assignOrder.linkOpened = true;
          assignOrder.linkOpenedAt = new Date();
          if (!assignOrder.timeline) assignOrder.timeline = [];
          assignOrder.timeline.push({
            event: "Driver accessed portal / session authenticated",
            timestamp: new Date(),
            notes: "Driver opened assignment link and logged into portal",
          });
          await assignOrder.save();
        }
        if (subUserId) {
          await recordDriverPortalLogin(subUserId, {
            ip: client.ip,
            userAgent: client.userAgent,
            assignOrder: assignOrder?._id || null,
            orderId: assignOrder?.orderId?._id || assignOrder?.orderId || null,
          });
        }
      } catch (trackErr) {
        logger.warn("Failed to update driver login tracking:", trackErr.message);
      }

      const orderIdVal =
        assignOrder?.orderId?._id || assignOrder?.orderId || null;
      const assignByVal =
        assignOrder?.assignBy?._id ||
        assignOrder?.assignBy ||
        driver?.operator?._id ||
        driver?.operator ||
        null;

      // Driver link token: ids only (no phone/email in the token) and short-lived.
      // The driver gets a fresh one each time they open the job link.
      const token = generateAccessToken(
        {
          _id: String(assignOrder?._id || subUserId),
          subUserDetail: subUserId ? String(subUserId) : null,
          orderId: orderIdVal ? String(orderIdVal) : null,
          assignBy: assignByVal ? String(assignByVal) : null,
          status: assignOrder?.status || "assigned",
          assignOrder: true,
        },
        { expiresInMs: DRIVER_LINK_TOKEN_TTL_MS },
      );

      return formatAssignOrderDetailsResponse(
        {
          details: assignOrder || {
            _id: subUserId,
            subUserDetail: activeDriverDoc,
            status: "assigned",
            orderId: null,
          },
          token,
        },
        PRICING_ROLES.OWNER,
      );
    } catch (error) {
      logger.error(error);
      throw error;
    }
  }
  async getAssignOrders(assignBy) {
    try {
      const assignOrders = await AssignOrder.find({
        assignBy: assignBy,
        status: "assigned",
      })
        .populate([
          "subUserDetail",
          {
            path: "orderId",
            populate: {
              path: ["user", "dumbster", "dustbin"],
            },
          },
        ])
        .lean();
      return formatAssignOrderList(assignOrders, PRICING_ROLES.OWNER);
    } catch (error) {
      logger.error(error);
      throw error;
    }
  }
  async updateOnItsWay(orderId) {
    console.log(orderId);
    const assignOrder = await AssignOrder.findOne({
      orderId: orderId,
      status: "assigned",
    });
    if (!assignOrder) {
      throw new NotFoundError("Assign Order not found");
    }
    if (assignOrder.status !== "assigned") {
      throw new BadRequestError("Assign Order is not assigned");
    }

    const updatedSession = await Order.findOne({
      _id: orderId,
      status: "accepted",
      to_id: assignOrder.assignBy,
    })
      .populate("to_id")
      .populate("user");

    if (updatedSession == null) {
      throw new NotFoundError("Order not found");
    }

    if (updatedSession.onway == true) {
      throw new BadRequestError("Order is already set on its way!");
    }

    const onwayCopy = orderMessages.onTheWay({
      customerName: updatedSession.user?.name,
      providerName: updatedSession.to_id?.name,
      serviceType: updatedSession.service_type,
      order: updatedSession,
    });

    updatedSession.onway = true;
    await updatedSession.save();
    await OrderTimeline.create({
      order: updatedSession._id,
      orderDeatil: updatedSession,
      ...timelineEntry(onwayCopy),
    });
    const link = `https://api.binsapp.ai/customer-orders?orderId=${updatedSession._id}`;
    await sendNotification({
      user: assignOrder.assignBy,
      to_id: updatedSession.user._id.toString(),
      description: onwayCopy.customer.description,
      type: "order",
      title: onwayCopy.customer.title,
      fcmtoken: updatedSession.user.fcmtoken,
      order: orderId,
      noti: true,
      email: updatedSession.user?.email || "",
      customEmailTemplate: true,
      html: buttonTemplate(
        link,
        onwayCopy.customer.title,
        onwayCopy.customer.description,
      ),
    });
    const socket = connectedUsers.get(updatedSession.user._id.toString());
    io.to(socket).emit("onway-order-rentee", {
      success: true,
      order: forCustomerSocket(formatOrderPayload(updatedSession, PRICING_ROLES.CUSTOMER)),
      title: onwayCopy.customer.title,
      message: onwayCopy.customer.description,
    });

    return driverSafeOrder(formatOrderPayload(updatedSession, PRICING_ROLES.OWNER));
  }
  async getAssignySubUser(assignBy) {
    try {
      const assignOrders = await AssignOrder.find({ assignBy: assignBy })
        .select("subUserDetail")
        .lean();
      const subUserIds = assignOrders.map((order) => order.subUserDetail);
      const subUsers = await SubUserDetail.find({ _id: { $in: subUserIds } });
      return subUsers;
    } catch (error) {
      logger.error(error);
      throw error;
    }
  }
  async completeOrderAssignUser(orderId, senderId, completion = null) {
    const updatedSession = await Order.findOne({
      _id: orderId,
      status: "accepted",
      to_id: senderId,
    })
      .populate("to_id")
      .populate("user")
      .populate("dumbster")
      .populate("dustbin")
      .populate("junkRemoval")
      .populate("treeRemoval");

    if (updatedSession == null) {
      throw new NotFoundError("Order not found.");
    }

    // If the delivery was started through the driver workflow, it must be
    // finished before the job can be completed (and the provider paid).
    const deliveryStatus = updatedSession.deliveryWorkflow?.status;
    if (["assigned", "en_route", "arrived"].includes(deliveryStatus)) {
      throw new BadRequestError(
        "Delivery isn't finished yet. Complete the delivery before completing the job.",
      );
    }

    // Mandatory Complete Job choice when an overage hold is on the order
    // (throws a BadRequestError with a provider-friendly message if missing).
    let overageSettlement = null;
    if (requiresCompletionChoice(updatedSession)) {
      validateCompletionChoice(updatedSession, completion);
      overageSettlement = await settleOverageHold(
        updatedSession,
        completion,
        senderId,
      );
    }

    await this.releaseServiceBooking(updatedSession);

    // Provider payout: same rules as the socket completion and admin retry
    // (utils/providerPayout.js). Wallet orders were already paid into the
    // provider's wallet at accept, so they get no transfer here.
    let payoutFailureReason = null;
    if (updatedSession.transfer !== true) {
      const payoutResult = await sendProviderPayout(updatedSession, {
        transactionMetadata: {
          reason: "Payment for order",
          service_type: normalizeServiceType(updatedSession.service_type),
          dumbsterId: updatedSession.dumbster?._id,
          dustbinId: updatedSession.dustbin?._id,
          junkRemovalId: updatedSession.junkRemoval?._id,
          treeRemovalId: updatedSession.treeRemoval?._id,
        },
      });
      if (payoutResult.status === "failed") {
        updatedSession.transfer = false;
        payoutFailureReason = payoutResult.message;
        logger.error("Provider payout failed on assign-order completion", payoutResult.message);
      }
    }
    const status = "completed";
    updatedSession.status = status;
    await updatedSession.save();
    if (payoutFailureReason && updatedSession.transfer !== true) {
      await recordPayoutFailure(updatedSession, payoutFailureReason);
    }
    await OrderTimeline.create({
      order: updatedSession._id,
      orderDeatil: updatedSession,
      message: "Order completed successfully!",
    });
    await User.findByIdAndUpdate(senderId, {
      $inc: {
        "ordersDetails.completed": 1,
        "ordersDetails.accepted": -1,
      },
    });
    await sendNotification({
      user: senderId,
      to_id: updatedSession.user._id.toString(),
      description:
        `Your Order has been ${status} by ` + updatedSession?.to_id?.name,
      type: "order",
      title: "Order update",
      fcmtoken: updatedSession.user.fcmtoken,
      order: orderId,
      noti: false,
      email: "",
    });

    if (updatedSession.user?.email) {
      await sendOrderEmailToUser(
        updatedSession.user?.email,
        orderId,
        updatedSession.address,
        updatedSession.price,
        updatedSession.to_id.name,
        updatedSession.to_id.phone,
        true,
      );
    }

    await sendNotification({
      user: updatedSession.to_id._id.toString(),
      to_id: updatedSession.to_id._id.toString(),
      description: `You have updated your order status to ${status}.`,
      type: "order",
      title: "Order update",
      fcmtoken: updatedSession.to_id.fcmtoken,
      order: orderId,
      noti: false,
      email: "",
    });

    if (updatedSession.to_id?.email) {
      await sendOrderEmailToUser(
        updatedSession.to_id?.email,
        orderId,
        updatedSession.address,
        updatedSession.price,
        updatedSession.user?.name,
        updatedSession.user?.phone,
        false,
      );
    }

    const renterSocketId = connectedUsers.get(senderId.toString());
    if (renterSocketId) {
      io.to(renterSocketId).emit("update-order-renter", {
        success: true,
        order: forProviderSocket(formatOrderPayload(updatedSession, PRICING_ROLES.OWNER)),
        title: "Order Update",
        message: `You have updated your order status to ${status}.`,
      });
    }

    const renteeSocketId = connectedUsers.get(
      updatedSession.user._id.toString(),
    );
    if (renteeSocketId) {
      io.to(renteeSocketId).emit("update-order-rentee", {
        success: true,
        order: forCustomerSocket(formatOrderPayload(updatedSession, PRICING_ROLES.CUSTOMER)),
        title: "Order Update",
        message:
          `Your Order has been ${status} by ` + updatedSession?.to_id?.name,
      });
    }
    const adminUser = await User.findOne({ type: "admin" })
      .select("type")
      .lean();

    if (adminUser) {
      io.to(adminUser?._id.toString()).emit("admin-noti", {
        success: true,
        title: "Order Update",
        message: `New Order have been completed by ${updatedSession?.user?.name} rentee and renter is ${updatedSession?.to_id?.name}`,
        type: "order",
      });
      await sendNotification({
        user: senderId,
        to_id: adminUser._id.toString(),
        description: `New Order have been completed by ${updatedSession?.user?.name} rentee and renter is ${updatedSession?.to_id?.name}`,
        type: "order",
        title: "Order Update",
        fcmtoken: "",
        order: orderId,
        email: "",
      });
    }

    await AssignOrder.findOneAndUpdate(
      {
        orderId: orderId,
        assignBy: senderId,
        status: { $nin: ["completed", "cancelled"] },
      },
      {
        $set: {
          status: "completed",
        },
      },
    );
    return {
      ...driverSafeOrder(formatOrderPayload(updatedSession, PRICING_ROLES.OWNER)),
      overageSettlement,
    };
  }

  async releaseServiceBooking(order) {
    const serviceType = normalizeServiceType(order.service_type);
    const startTime = new Date(order.start_date).getTime();
    const endTime = new Date(order.end_date).getTime();

    if (serviceType === "Dumbster" || serviceType === "Porta Potty") {
      const dustbin = await Dustbin.findById(order.dustbin);
      if (!dustbin) {
        throw new NotFoundError("Dustbin not found");
      }
      dustbin.bookings = dustbin.bookings.filter((booking) => {
        return !(
          new Date(booking.startDate).getTime() === startTime &&
          new Date(booking.endDate).getTime() === endTime
        );
      });
      await dustbin.save();
      return;
    }

    if (serviceType === "Junk Removal") {
      const junkRemovalId =
        order.junkRemoval?._id ||
        order.junkRemoval ||
        order.to_id?.junkRemoval?._id ||
        order.to_id?.junkRemoval;
      if (!junkRemovalId) return;
      const junkRemoval = await JunkRemoval.findById(junkRemovalId);
      if (!junkRemoval) return;
      junkRemoval.bookings = (junkRemoval.bookings || []).filter((booking) => {
        return !(
          new Date(booking.startDate).getTime() === startTime &&
          new Date(booking.endDate).getTime() === endTime
        );
      });
      await junkRemoval.save();
      return;
    }

    if (serviceType === "Tree Removal") {
      const treeRemovalId =
        order.treeRemoval?._id ||
        order.treeRemoval ||
        order.to_id?.treeRemoval?._id ||
        order.to_id?.treeRemoval;
      if (!treeRemovalId) return;
      const treeRemoval = await TreeRemoval.findById(treeRemovalId);
      if (!treeRemoval) return;
      treeRemoval.bookings = (treeRemoval.bookings || []).filter((booking) => {
        return !(
          new Date(booking.startDate).getTime() === startTime &&
          new Date(booking.endDate).getTime() === endTime
        );
      });
      await treeRemoval.save();
    }
  }
  async updatelocation(userId, currentlat, currentlng, assignBy) {
    try {
      // Create an object to store the fields to be updated

      const user = await SubUserDetail.findByIdAndUpdate(
        userId,
        {
          location: {
            type: "Point",
            coordinates: [currentlng, currentlat],
          },
        },
        {
          new: true,
        },
      );

      if (!user)
        throw new NotFoundError("The User with the given ID was not found.");

      const orders = await AssignOrder.find({
        subUserDetail: userId,
        status: "assigned",
      })
        .populate("orderId", "user onway")
        .lean();

      for (const order of orders) {
        if (!order.orderId || !order.orderId.user) continue;

        const userSocketId = connectedUsers.get(order.orderId.user.toString());
        const RenterSocketId = connectedUsers.get(order.assignBy.toString());

        // `order` kept for backward-compat; `orderId`/`userId` match the app's
        // preferred shape. `userId` is the assigned driver being tracked.
        const payload = {
          order: order.orderId._id,
          orderId: order.orderId._id,
          userId: userId,
          currentlat,
          currentlng,
          onway: order.orderId.onway === true,
        };

        if (userSocketId) {
          io.to(userSocketId).emit("location-update", payload);
        }
        if (RenterSocketId) {
          io.to(RenterSocketId).emit("location-update", payload);
        }
      }

      const assignOrders = await AssignOrder.find({
        assignBy: assignBy,
        status: "assigned",
      })
        .populate(["orderId", "subUserDetail"])
        .lean();

      const assignBySocketId = connectedUsers.get(
        assignOrders[0].assignBy.toString(),
      );
      console.log("assignBySocketId", assignBySocketId);
      console.log("assignOrders", assignOrders[0].assignBy.toString());
      if (assignBySocketId) {
        io.to(assignBySocketId).emit("location-update-drivers", {
          data: assignOrders,
        });
      }
    } catch (error) {
      logger.error(error);
      throw error;
    }
  }
  async sendMessage(body, to) {
    // Shared sender: picks a real phone number for US/Canada (carriers there
    // reject a name like "Bins App" as sender) and writes every SMS to SmsLog.
    const { sendSMS } = await import("../../utils/sendSMS.js");
    const result = await sendSMS({
      to,
      body,
      type: "dispatch_alert",
      metadata: { source: "driver_portal" },
    });
    if (!result?.success) {
      const error = new Error(result?.message || "Driver SMS failed");
      logger.error(error);
      throw error;
    }
    return result;
  }
  async getSubusers(assignBy, page = 1, limit = 10) {
    try {
      const skip = (Number(page) - 1) * Number(limit);
      const limitCount = Number(limit);

      const assignOrder = await AssignOrder.aggregate([
        {
          $match: {
            assignBy: assignBy,
          },
        },
        {
          $group: {
            _id: "$subUserDetail",
          },
        },
        {
          $lookup: {
            from: "subuserdetails",
            localField: "_id",
            foreignField: "_id",
            as: "detail",
          },
        },
        {
          $unwind: "$detail",
        },
        {
          $replaceRoot: {
            newRoot: "$detail",
          },
        },
        {
          $skip: skip,
        },
        {
          $limit: limitCount,
        },
      ]);
      return assignOrder;
    } catch (error) {
      logger.error(error);
      throw error;
    }
  }
  async dropoffOrder({ orderId, dropoffimage }, senderId) {
    try {
      const updatedSession = await Order.findOne({
        _id: orderId,
        status: "accepted",
        to_id: senderId,
      })
        .populate("to_id")
        .populate("user")
        .populate("dumbster")
        .populate("dustbin");
      if (updatedSession == null) {
        const renterSocket = connectedUsers.get(senderId.toString());
        if (renterSocket) {
          io.to(renterSocket).emit("update-order-renter", {
            success: false,
            title: "Order Update",
            message: "Order not found.",
          });
        }
        return { success: false, message: "Order not found" };
      }

      updatedSession.dropoffimage = dropoffimage;
      await updatedSession.save();
      await OrderTimeline.create({
        order: updatedSession._id,
        orderDeatil: updatedSession,
        message: "Order dropoff successfully!",
      });
      await sendNotification({
        user: senderId,
        to_id: updatedSession.user._id.toString(),
        description:
          `Your Order has been dropoff by ` + updatedSession?.to_id?.name,
        type: "order",
        title: "Order update",
        fcmtoken: updatedSession.user.fcmtoken,
        order: orderId,
        noti: false,
        email: updatedSession.user?.email || "",
      });

      await sendNotification({
        user: updatedSession.to_id._id.toString(),
        to_id: updatedSession.to_id._id.toString(),
        description: `You have dropoff your order to its location.`,
        type: "order",
        title: "Order update",
        fcmtoken: updatedSession.to_id.fcmtoken,
        order: orderId,
        noti: false,
        email: updatedSession.to_id?.email || "",
      });
      const renterSocket = connectedUsers.get(senderId.toString());
      if (renterSocket) {
        io.to(renterSocket).emit("dropoff-order-renter", {
          success: true,
          order: forProviderSocket(formatOrderPayload(updatedSession, PRICING_ROLES.OWNER)),
          title: "Order Update",
          message: `You have dropped off your order to its location.`,
        });
      }

      const customerSocket = connectedUsers.get(
        updatedSession.user._id.toString(),
      );
      if (customerSocket) {
        io.to(customerSocket).emit("dropoff-order-rentee", {
          success: true,
          order: forCustomerSocket(formatOrderPayload(updatedSession, PRICING_ROLES.CUSTOMER)),
          title: "Order Update",
          message: `Bins has arrived, your dumpster has been dropped off`,
        });
      }
      return {
        success: true,
        title: "Order Update",
        message: `You have dropped off your order to its location.`,
      };
    } catch (error) {
      console.log(error);
      logger.error(error.message);
      throw error;
    }
  }
  async deliveryProof(subUserId, assignBy, { orderId, proofOfWorkDone }) {
    if (!orderId) {
      throw new BadRequestError("Order ID is required");
    }

    const assignOrder = await AssignOrder.findOne({
      orderId,
      subUserDetail: subUserId,
      status: { $nin: ["cancelled", "completed"] },
    });
    if (!assignOrder) {
      throw new NotFoundError("Assigned order not found");
    }
    const assignById = assignBy?._id || assignBy;
    if (
      assignById &&
      assignOrder.assignBy.toString() !== assignById.toString()
    ) {
      throw new ForbiddenError("Not authorized for this order");
    }

    const ownerId = assignOrder.assignBy;
    const updatedSession = await Order.findOneAndUpdate(
      {
        _id: orderId,
        status: "accepted",
        to_id: ownerId,
      },
      {
        proofOfWorkDone,
        dropoffimage: proofOfWorkDone[0],
        "deliveryWorkflow.deliveryPhotos": proofOfWorkDone,
      },
      { new: true, runValidators: true },
    )
      .populate("to_id")
      .populate("user")
      .populate("dumbster")
      .populate("dustbin");

    if (!updatedSession) {
      throw new NotFoundError("Order not found");
    }

    await AssignOrder.findByIdAndUpdate(assignOrder._id, {
      $push: {
        timeline: {
          event: "Delivery proof photos uploaded",
          timestamp: new Date(),
          photos: proofOfWorkDone,
        },
      },
    });

    const submitCopy = orderMessages.proofSubmitted({
      customerName: updatedSession.user?.name,
      providerName: updatedSession.to_id?.name,
      serviceType: updatedSession.service_type,
      order: updatedSession,
    });

    await OrderTimeline.create({
      order: updatedSession._id,
      orderDeatil: updatedSession,
      ...timelineEntry(submitCopy),
    });

    const customerLink = `https://api.binsapp.ai/customer-orders?orderId=${updatedSession._id}`;
    const ownerLink = `https://api.binsapp.ai/owner-orders?orderId=${updatedSession._id}`;

    const adminUser = await User.findOne({
      $or: [{ type: "admin" }, { role: "admin" }],
    })
      .select("fcmtoken")
      .lean();

    const notifyPromises = [
      sendNotification({
        user: ownerId,
        to_id: updatedSession.user._id.toString(),
        description: submitCopy.customer.description,
        type: "order",
        title: submitCopy.customer.title,
        fcmtoken: updatedSession.user.fcmtoken,
        order: updatedSession._id.toString(),
        noti: false,
        email: updatedSession.user?.email || "",
        customEmailTemplate: true,
        html: buttonTemplate(
          customerLink,
          submitCopy.customer.title,
          submitCopy.customer.description,
        ),
      }),
      sendNotification({
        user: updatedSession.to_id._id.toString(),
        to_id: updatedSession.to_id._id.toString(),
        description: submitCopy.operator.description,
        type: "order",
        title: submitCopy.operator.title,
        fcmtoken: updatedSession.to_id.fcmtoken,
        order: updatedSession._id.toString(),
        noti: false,
        email: updatedSession.to_id?.email || "",
        customEmailTemplate: true,
        html: buttonTemplate(
          ownerLink,
          submitCopy.operator.title,
          submitCopy.operator.description,
        ),
      }),
    ];

    if (adminUser) {
      io.to(`user_${adminUser._id.toString()}`).emit("admin-noti", {
        success: true,
        title: submitCopy.admin.title,
        message: submitCopy.admin.description,
        type: "order",
      });
      notifyPromises.push(
        sendNotification({
          user: ownerId,
          to_id: adminUser._id.toString(),
          description: submitCopy.admin.description,
          type: "order",
          title: submitCopy.admin.title,
          fcmtoken: adminUser?.fcmtoken || "",
          order: updatedSession._id.toString(),
          email: "",
        }),
      );
    }

    io.to(`user_${ownerId.toString()}`).emit("proofofworkdone-order-renter", {
      success: true,
      order: forProviderSocket(formatOrderPayload(updatedSession, PRICING_ROLES.OWNER)),
      title: submitCopy.operator.title,
      message: submitCopy.operator.description,
    });
    io.to(`user_${updatedSession.user._id.toString()}`).emit(
      "proofofworkdone-order-rentee",
      {
        success: true,
        order: forCustomerSocket(formatOrderPayload(updatedSession, PRICING_ROLES.CUSTOMER)),
        title: submitCopy.customer.title,
        message: submitCopy.customer.description,
      },
    );

    Promise.all(notifyPromises).catch((err) =>
      logger.error("Proof submit notification failed", err),
    );

    return driverSafeOrder(formatOrderPayload(updatedSession, PRICING_ROLES.OWNER));
  }

  async getAssignOrderList(userId, page, limit) {
    // console.log(userId);
    try {
      const skip = (Number(page) - 1) * Number(limit);
      const limitCount = Number(limit);
      const assignOrderList = await AssignOrder.find({
        subUserDetail: userId,
      })
        .populate([
          DRIVER_ORDER_POPULATE,
          // Drivers only need who hired them; never send the provider's full account
          // (EIN, Stripe ids, balance, login security...).
          { path: "assignBy", select: "name comp_name phone email profilePicture" },
        ])
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limitCount)
        .lean();
      const total = await AssignOrder.countDocuments({
        subUserDetail: userId,
      });
      return {
        assignOrderList: formatAssignOrderList(
          assignOrderList,
          PRICING_ROLES.OWNER,
        ),
        total,
        page,
        limit,
      };
    } catch (error) {
      console.log(error);
      logger.error(error.message);
      throw error;
    }
  }
  async updateFcmToken(userId, fcmtoken) {
    try {
      const user = await SubUserDetail.findOneAndUpdate(
        { _id: userId },
        { $set: { fcmtoken } },
        { new: true },
      );
      return user;
    } catch (error) {
      console.log(error);
      logger.error(error.message);
      throw error;
    }
  }

  /**
   * 1. Get saved driver list for operator (including self option)
   */
  async getOperatorDrivers(operatorId) {
    try {
      const operator = await User.findById(operatorId)
        .select("name phone email profilePicture")
        .lean();
      if (!operator) throw new NotFoundError("Operator not found");

      const drivers = await SubUserDetail.find({
        $or: [
          { operator: operatorId },
          { _id: { $in: await this.getDriverIdsForOperator(operatorId) } },
        ],
        status: { $ne: "inactive" },
      }).lean();

      // Attach dynamic active jobs count
      const activeJobs = await AssignOrder.aggregate([
        {
          $match: {
            assignBy: new mongoose.Types.ObjectId(operatorId),
            status: { $in: ["assigned", "dispatched", "en_route", "arrived"] },
          },
        },
        { $group: { _id: "$subUserDetail", count: { $sum: 1 } } },
      ]);
      const jobCountMap = new Map(
        activeJobs.map((j) => [j._id.toString(), j.count]),
      );

      // Attach dynamic completed jobs count from AssignOrder
      const completedJobs = await AssignOrder.aggregate([
        {
          $match: {
            assignBy: new mongoose.Types.ObjectId(operatorId),
            status: { $in: ["delivered", "completed"] },
          },
        },
        { $group: { _id: "$subUserDetail", count: { $sum: 1 } } },
      ]);
      const completedCountMap = new Map(
        completedJobs.map((j) => [j._id.toString(), j.count]),
      );

      // Attach total lifetime assigned jobs from AssignOrder
      const totalJobs = await AssignOrder.aggregate([
        {
          $match: {
            assignBy: new mongoose.Types.ObjectId(operatorId),
          },
        },
        { $group: { _id: "$subUserDetail", count: { $sum: 1 } } },
      ]);
      const totalCountMap = new Map(
        totalJobs.map((j) => [j._id.toString(), j.count]),
      );

      // Also query Order directly for direct driver assignments that were completed
      const directCompletedDeliveries = await Order.aggregate([
        {
          $match: {
            to_id: new mongoose.Types.ObjectId(operatorId),
            $or: [
              { "deliveryWorkflow.status": "delivered" },
              { "pickupWorkflow.status": "picked_up" },
              { status: "completed" },
            ],
          },
        },
        {
          $group: {
            _id: "$deliveryWorkflow.assignedDriver",
            count: { $sum: 1 },
          },
        },
      ]);
      const directCompletedMap = new Map(
        directCompletedDeliveries
          .filter((d) => d._id)
          .map((d) => [d._id.toString(), d.count]),
      );

      // Attach latest assignment & invite/login status per driver
      const latestAssignments = await AssignOrder.aggregate([
        {
          $match: {
            assignBy: new mongoose.Types.ObjectId(operatorId),
          },
        },
        { $sort: { createdAt: -1 } },
        {
          $group: {
            _id: "$subUserDetail",
            latestId: { $first: "$_id" },
            latestOrderId: { $first: "$orderId" },
            latestStatus: { $first: "$status" },
            latestCreatedAt: { $first: "$createdAt" },
            latestRequestSentAt: { $first: "$requestSentAt" },
            latestLinkOpened: { $first: "$linkOpened" },
            latestLinkOpenedAt: { $first: "$linkOpenedAt" },
          },
        },
      ]);
      const latestAssignMap = new Map(
        latestAssignments.map((a) => [a._id.toString(), a]),
      );

      let maxCompleted = 0;
      const formattedDrivers = drivers.map((d) => {
        const idStr = d._id.toString();
        const fromAssign = completedCountMap.get(idStr) || 0;
        const fromDirect = directCompletedMap.get(idStr) || 0;
        const completedCount = Math.max(fromAssign, fromDirect);
        const totalCount = Math.max(totalCountMap.get(idStr) || 0, completedCount);
        if (completedCount > maxCompleted) {
          maxCompleted = completedCount;
        }

        const latestAssign = latestAssignMap.get(idStr);

        // Check request status (invite / assignment sent)
        const isInviteSent = Boolean(d.lastInviteSentAt || latestAssign);
        const lastInviteSentAt =
          d.lastInviteSentAt ||
          latestAssign?.latestRequestSentAt ||
          latestAssign?.latestCreatedAt ||
          null;

        // Check login status (portal session opened, GPS active, or FCM token registered)
        const hasGps = Boolean(
          d.location?.coordinates &&
            (d.location.coordinates[0] !== 0 || d.location.coordinates[1] !== 0),
        );
        const isLoggedIn = Boolean(
          d.isLoggedIn ||
            d.lastLoginAt ||
            latestAssign?.latestLinkOpened ||
            d.fcmtoken ||
            hasGps,
        );
        const lastLoginAt =
          d.lastLoginAt ||
          latestAssign?.latestLinkOpenedAt ||
          (hasGps ? d.updatedAt : null);

        const latestAssignLink = latestAssign
          ? `https://api.binsapp.ai/assign-driver?token=${latestAssign.latestId}`
          : d.lastInviteLink || `https://api.binsapp.ai/assign-driver`;

        // eslint-disable-next-line no-unused-vars
        const { fcmtoken: _fcm, loginHistory: _hist, ...driverFields } = d;
        return {
          ...driverFields,
          hasApp: Boolean(d.fcmtoken),
          lastActiveAt: d.lastActiveAt || null,
          lastDevice: describeUserAgent(d.loginHistory?.[0]?.userAgent),
          activeJobsCount: jobCountMap.get(idStr) || 0,
          completedJobsCount: completedCount,
          totalJobsCount: totalCount,
          isInviteSent,
          lastInviteSentAt,
          inviteSentCount: d.inviteSentCount || (isInviteSent ? 1 : 0),
          isLoggedIn,
          lastLoginAt,
          loginCount: d.loginCount || (isLoggedIn ? 1 : 0),
          latestAssignLink,
          latestAssignId: latestAssign?.latestId || null,
          latestAssignStatus: latestAssign?.latestStatus || null,
          linkOpened: Boolean(latestAssign?.latestLinkOpened || d.isLoggedIn),
        };
      });

      // Sort drivers by completedJobsCount desc
      formattedDrivers.sort(
        (a, b) => (b.completedJobsCount || 0) - (a.completedJobsCount || 0)
      );

      // Mark top performer and rank
      formattedDrivers.forEach((d, index) => {
        d.rank = index + 1;
        d.isTopPerformer = maxCompleted > 0 && d.completedJobsCount === maxCompleted;
      });

      return {
        operator: {
          _id: operator._id,
          name: operator.name || "Owner/Operator",
          phone: operator.phone || "",
          email: operator.email || "",
          isSelf: true,
        },
        drivers: formattedDrivers,
      };
    } catch (error) {
      logger.error("getOperatorDrivers error:", error);
      throw error;
    }
  }

  async deleteOperatorDriver(operatorId, driverId) {
    try {
      const driver = await SubUserDetail.findOne({
        _id: driverId,
        operator: operatorId,
      });
      if (!driver) {
        throw new NotFoundError("Driver not found or unauthorized");
      }
      driver.status = "inactive";
      await driver.save();
      return { message: "Driver deactivated successfully", driverId };
    } catch (error) {
      logger.error("deleteOperatorDriver error:", error);
      throw error;
    }
  }

  async getOperatorDriverDetails(operatorId, driverId) {
    try {
      const operatorObjectId = new mongoose.Types.ObjectId(operatorId);
      // Only this provider's drivers: added by them, or ever assigned a job by them.
      const assignedIds = await this.getDriverIdsForOperator(operatorId);
      const ownedFilter = {
        $or: [{ operator: operatorObjectId }, { _id: { $in: assignedIds } }],
      };
      let driver = null;
      if (mongoose.Types.ObjectId.isValid(driverId)) {
        driver = await SubUserDetail.findOne({ _id: driverId, ...ownedFilter }).lean();
      }
      if (!driver) {
        driver = await SubUserDetail.findOne({
          $and: [
            ownedFilter,
            { $or: [{ phone: String(driverId) }, { name: String(driverId) }] },
          ],
        }).lean();
      }
      if (!driver) {
        throw new NotFoundError("Driver not found");
      }
      return await this.buildDriverDetails(driver, operatorObjectId);
    } catch (error) {
      logger.error("getOperatorDriverDetails error:", error);
      throw error;
    }
  }

  /**
   * Full driver profile: identity, portal sign-ins, invites, GPS, jobs and
   * recent activity. operatorObjectId limits the jobs to one provider (the
   * provider view); null means every provider (admin view).
   */
  async buildDriverDetails(driver, operatorObjectId = null) {
    try {
      const driverObjectId = driver._id;

      // Find all AssignOrder records for this driver by this operator
      const assignOrders = await AssignOrder.find({
        subUserDetail: driverObjectId,
        ...(operatorObjectId ? { assignBy: operatorObjectId } : {}),
      })
        .populate({
          path: "orderId",
          populate: {
            path: "user",
            select: "name comp_name email phone profilePicture",
          },
        })
        .sort({ createdAt: -1 })
        .lean();

      // Find direct orders where driver is assigned in deliveryWorkflow or pickupWorkflow
      const directOrders = await Order.find({
        ...(operatorObjectId ? { to_id: operatorObjectId } : {}),
        $or: [
          { "deliveryWorkflow.assignedDriver": driverObjectId },
          { "pickupWorkflow.assignedDriver": driverObjectId },
        ],
      })
        .populate("user", "name comp_name email phone profilePicture")
        .sort({ createdAt: -1 })
        .lean();

      // Build unified order list deduplicated by order ID
      const orderMap = new Map();

      for (const ao of assignOrders) {
        const ord = ao.orderId;
        if (!ord || !ord._id) continue;
        const ordIdStr = ord._id.toString();

        const assignStatus = String(ao.status || "").toLowerCase();
        const ordStatus = String(ord.status || "").toLowerCase();
        const delivStatus = String(ord.deliveryWorkflow?.status || "").toLowerCase();
        const pickupStatus = String(ord.pickupWorkflow?.status || "").toLowerCase();

        let categoryStatus = "in_progress";
        if (
          assignStatus === "completed" ||
          assignStatus === "delivered" ||
          ordStatus === "completed" ||
          delivStatus === "delivered" ||
          pickupStatus === "picked_up"
        ) {
          categoryStatus = "delivered";
        } else if (
          assignStatus === "cancelled" ||
          assignStatus === "cancel_request" ||
          ordStatus === "cancelled"
        ) {
          categoryStatus = "cancelled";
        } else if (
          assignStatus === "en_route" ||
          assignStatus === "on_route" ||
          assignStatus === "on_way" ||
          ordStatus === "dispatched" ||
          ordStatus === "en_route" ||
          delivStatus === "en_route" ||
          pickupStatus === "en_route"
        ) {
          categoryStatus = "on_way";
        } else {
          categoryStatus = "in_progress";
        }

        const price = Number(ord.amount || ord.price || 0);

        orderMap.set(ordIdStr, {
          id: ord._id,
          assignmentId: ao._id,
          orderNumber:
            ord.orderNumber ||
            `#ORD-${ordIdStr.slice(-6).toUpperCase()}`,
          serviceType: serviceLabel(ord.service_type),
          category: ord.category || ord.commercialSize || "Standard Equipment",
          customer: {
            name:
              ord.user?.name ||
              ord.user?.comp_name ||
              "Valued Customer",
            phone: ord.user?.phone || "",
            email: ord.user?.email || "",
          },
          address: ord.address || ord.location || "Client Delivery Site",
          price,
          startDate: ord.start_date || ord.delivery_date || ord.createdAt,
          endDate: ord.end_date || ord.pickup_date || null,
          categoryStatus,
          status: ord.status || "in_progress",
          assignmentStatus: ao.status || "assigned",
          updatedAt: ao.updatedAt || ord.updatedAt || ord.createdAt,
          createdAt: ord.createdAt,
        });
      }

      for (const ord of directOrders) {
        const ordIdStr = ord._id.toString();
        if (orderMap.has(ordIdStr)) continue;

        const ordStatus = String(ord.status || "").toLowerCase();
        const delivStatus = String(ord.deliveryWorkflow?.status || "").toLowerCase();
        const pickupStatus = String(ord.pickupWorkflow?.status || "").toLowerCase();

        let categoryStatus = "in_progress";
        if (
          ordStatus === "completed" ||
          delivStatus === "delivered" ||
          pickupStatus === "picked_up"
        ) {
          categoryStatus = "delivered";
        } else if (ordStatus === "cancelled") {
          categoryStatus = "cancelled";
        } else if (
          ordStatus === "dispatched" ||
          ordStatus === "en_route" ||
          delivStatus === "en_route" ||
          pickupStatus === "en_route"
        ) {
          categoryStatus = "on_way";
        } else {
          categoryStatus = "in_progress";
        }

        const price = Number(ord.amount || ord.price || 0);

        orderMap.set(ordIdStr, {
          id: ord._id,
          assignmentId: null,
          orderNumber:
            ord.orderNumber ||
            `#ORD-${ordIdStr.slice(-6).toUpperCase()}`,
          serviceType: serviceLabel(ord.service_type),
          category: ord.category || ord.commercialSize || "Standard Equipment",
          customer: {
            name:
              ord.user?.name ||
              ord.user?.comp_name ||
              "Valued Customer",
            phone: ord.user?.phone || "",
            email: ord.user?.email || "",
          },
          address: ord.address || ord.location || "Client Delivery Site",
          price,
          startDate: ord.start_date || ord.delivery_date || ord.createdAt,
          endDate: ord.end_date || ord.pickup_date || null,
          categoryStatus,
          status: ord.status || "in_progress",
          assignmentStatus: delivStatus || ord.status || "assigned",
          updatedAt: ord.updatedAt || ord.createdAt,
          createdAt: ord.createdAt,
        });
      }

      const allOrders = Array.from(orderMap.values()).sort(
        (a, b) => new Date(b.createdAt) - new Date(a.createdAt)
      );

      let deliveredCount = 0;
      let onWayCount = 0;
      let inProgressCount = 0;
      let cancelledCount = 0;
      let revenueGenerated = 0;

      for (const ord of allOrders) {
        if (ord.categoryStatus === "delivered") {
          deliveredCount++;
          revenueGenerated += ord.price;
        } else if (ord.categoryStatus === "on_way") {
          onWayCount++;
        } else if (ord.categoryStatus === "cancelled") {
          cancelledCount++;
        } else {
          inProgressCount++;
        }
      }

      const totalOrders = allOrders.length;
      const completionRate =
        totalOrders > 0
          ? `${((deliveredCount / totalOrders) * 100).toFixed(1)}%`
          : "100.0%";

      // Recent activity: every timeline event of this driver's assignments.
      const activity = [];
      for (const ao of assignOrders) {
        const ord = ao.orderId;
        const orderNumber =
          ord?.orderNumber ||
          (ord?._id ? `#ORD-${String(ord._id).slice(-6).toUpperCase()}` : "");
        for (const ev of ao.timeline || []) {
          activity.push({
            event: ev.event,
            notes: ev.notes || "",
            at: ev.timestamp,
            orderId: ord?._id || null,
            orderNumber,
            assignmentType: ao.assignmentType || "delivery",
            photos: Array.isArray(ev.photos) ? ev.photos.length : 0,
          });
        }
      }
      activity.sort((a, b) => new Date(b.at) - new Date(a.at));

      const orderNumberById = new Map(
        allOrders.map((o) => [String(o.id), o.orderNumber]),
      );
      const loginHistory = (driver.loginHistory || []).map((h) => ({
        at: h.at,
        lastSeenAt: h.lastSeenAt || h.at,
        device: describeUserAgent(h.userAgent),
        ip: maskIp(h.ip),
        orderId: h.orderId || null,
        orderNumber: h.orderId ? orderNumberById.get(String(h.orderId)) || "" : "",
      }));

      const coords = driver.location?.coordinates || [];
      const hasGps = coords.length === 2 && (coords[0] !== 0 || coords[1] !== 0);
      const latestAssign = assignOrders[0] || null;

      return {
        driver: {
          id: driver._id,
          name: driver.name || "Field Driver",
          phone: driver.phone || "",
          email: driver.email || "",
          avatar: driver.avatar || "",
          notes: driver.notes || "",
          status: driver.status || "active",
          rating: "5.0 ★",
          completionRate,
          vehicle: driver.vehicle || "Hauling Truck",
          createdAt: driver.createdAt,
          updatedAt: driver.updatedAt,
          hasApp: Boolean(driver.fcmtoken),
        },
        access: {
          isLoggedIn: Boolean(driver.isLoggedIn),
          lastLoginAt: driver.lastLoginAt || null,
          lastActiveAt: driver.lastActiveAt || null,
          loginCount: driver.loginCount || 0,
          lastDevice: loginHistory[0]?.device || null,
          lastInviteSentAt: driver.lastInviteSentAt || latestAssign?.requestSentAt || null,
          inviteSentCount: driver.inviteSentCount || 0,
          linkOpened: Boolean(latestAssign?.linkOpened),
          linkOpenedAt: latestAssign?.linkOpenedAt || null,
          latestAssignLink: latestAssign
            ? `https://api.binsapp.ai/assign-driver?token=${latestAssign._id}`
            : driver.lastInviteLink || "",
        },
        location: hasGps
          ? { lat: coords[1], lng: coords[0], updatedAt: driver.lastActiveAt || driver.updatedAt }
          : null,
        loginHistory,
        activity: activity.slice(0, 40),
        kpis: {
          total: totalOrders,
          delivered: deliveredCount,
          inProgress: inProgressCount,
          onWay: onWayCount,
          cancelled: cancelledCount,
          revenue: Math.round(revenueGenerated),
          completionRate,
        },
        orders: allOrders,
      };
    } catch (error) {
      logger.error("buildDriverDetails error:", error);
      throw error;
    }
  }

  async getDriverIdsForOperator(operatorId) {
    const assignments = await AssignOrder.find({ assignBy: operatorId })
      .select("subUserDetail")
      .lean();
    return assignments.map((a) => a.subUserDetail);
  }

  /**
   * Admin: every provider's drivers, with their provider, portal access and
   * job counts. search matches name / phone / email.
   */
  async adminListDrivers({ search = "", page = 1, limit = 20, status = "all", access = "all" } = {}) {
    try {
      const pageNum = Math.max(1, Number(page) || 1);
      const limitNum = Math.min(100, Math.max(1, Number(limit) || 20));
      const filter = {};
      if (status === "active" || status === "inactive") filter.status = status;
      if (access === "logged_in") filter.isLoggedIn = true;
      if (access === "never") filter.$or = [{ isLoggedIn: false }, { isLoggedIn: { $exists: false } }];
      const q = String(search || "").trim();
      if (q) {
        const rx = new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
        filter.$and = [{ $or: [{ name: rx }, { phone: rx }, { email: rx }] }];
      }

      const [rows, total, summaryAgg] = await Promise.all([
        SubUserDetail.find(filter)
          .select({ fcmtoken: 0, lastInviteLink: 0, loginHistory: { $slice: 1 } })
          .populate("operator", "name comp_name phone email profilePicture")
          .sort({ lastActiveAt: -1, createdAt: -1 })
          .skip((pageNum - 1) * limitNum)
          .limit(limitNum)
          .lean(),
        SubUserDetail.countDocuments(filter),
        SubUserDetail.aggregate([
          {
            $group: {
              _id: null,
              total: { $sum: 1 },
              active: { $sum: { $cond: [{ $ne: ["$status", "inactive"] }, 1, 0] } },
              loggedIn: { $sum: { $cond: [{ $eq: ["$isLoggedIn", true] }, 1, 0] } },
            },
          },
        ]),
      ]);

      const ids = rows.map((r) => r._id);
      const jobAgg = await AssignOrder.aggregate([
        { $match: { subUserDetail: { $in: ids } } },
        { $sort: { createdAt: -1 } },
        {
          $group: {
            _id: "$subUserDetail",
            total: { $sum: 1 },
            active: {
              $sum: {
                $cond: [{ $in: ["$status", ["assigned", "dispatched", "en_route", "arrived"]] }, 1, 0],
              },
            },
            completed: {
              $sum: { $cond: [{ $in: ["$status", ["delivered", "completed"]] }, 1, 0] },
            },
            lastAssignBy: { $first: "$assignBy" },
            lastJobAt: { $first: "$createdAt" },
          },
        },
      ]);
      const jobMap = new Map(jobAgg.map((j) => [String(j._id), j]));

      // Older drivers have no `operator`: use the provider of their latest job.
      const missingOps = [
        ...new Set(
          rows
            .filter((r) => !r.operator)
            .map((r) => jobMap.get(String(r._id))?.lastAssignBy)
            .filter(Boolean)
            .map(String),
        ),
      ];
      const fallbackOps = missingOps.length
        ? await User.find({ _id: { $in: missingOps } })
            .select("name comp_name phone email profilePicture")
            .lean()
        : [];
      const opMap = new Map(fallbackOps.map((u) => [String(u._id), u]));

      const drivers = rows.map((r) => {
        const jobs = jobMap.get(String(r._id)) || {};
        // eslint-disable-next-line no-unused-vars
        const { loginHistory, ...rest } = r;
        return {
          ...rest,
          provider: r.operator || opMap.get(String(jobs.lastAssignBy)) || null,
          lastDevice: describeUserAgent(loginHistory?.[0]?.userAgent),
          jobs: {
            total: jobs.total || 0,
            active: jobs.active || 0,
            completed: jobs.completed || 0,
            lastJobAt: jobs.lastJobAt || null,
          },
        };
      });

      const summary = summaryAgg[0] || { total: 0, active: 0, loggedIn: 0 };
      return {
        drivers,
        summary: { total: summary.total, active: summary.active, loggedIn: summary.loggedIn },
        pagination: {
          page: pageNum,
          limit: limitNum,
          total,
          totalPages: Math.max(1, Math.ceil(total / limitNum)),
        },
      };
    } catch (error) {
      logger.error("adminListDrivers error:", error);
      throw error;
    }
  }

  /** Admin: one driver's full profile across every provider. */
  async adminGetDriverDetails(driverId) {
    try {
      if (!mongoose.Types.ObjectId.isValid(driverId)) {
        throw new BadRequestError("Invalid driver id");
      }
      const driver = await SubUserDetail.findById(driverId).lean();
      if (!driver) throw new NotFoundError("Driver not found");

      const details = await this.buildDriverDetails(driver, null);

      // Providers this driver has worked for (owner first, then by job count).
      const byProvider = await AssignOrder.aggregate([
        { $match: { subUserDetail: driver._id } },
        { $group: { _id: "$assignBy", jobs: { $sum: 1 }, lastJobAt: { $max: "$createdAt" } } },
        { $sort: { jobs: -1 } },
      ]);
      const providerIds = [
        ...new Set([
          ...(driver.operator ? [String(driver.operator)] : []),
          ...byProvider.map((p) => String(p._id)),
        ]),
      ];
      const users = await User.find({ _id: { $in: providerIds } })
        .select("name comp_name phone email profilePicture")
        .lean();
      const userMap = new Map(users.map((u) => [String(u._id), u]));
      const jobsMap = new Map(byProvider.map((p) => [String(p._id), p]));
      const providers = providerIds
        .map((id) => {
          const u = userMap.get(id);
          if (!u) return null;
          return {
            ...u,
            isOwner: String(driver.operator || "") === id,
            jobs: jobsMap.get(id)?.jobs || 0,
            lastJobAt: jobsMap.get(id)?.lastJobAt || null,
          };
        })
        .filter(Boolean);

      return {
        ...details,
        providers,
        // Admins see the full IP of each sign-in.
        loginHistory: (driver.loginHistory || []).map((h, i) => ({
          ...details.loginHistory[i],
          ip: String(h.ip || "").replace(/^::ffff:/, ""),
          userAgent: h.userAgent || "",
        })),
      };
    } catch (error) {
      logger.error("adminGetDriverDetails error:", error);
      throw error;
    }
  }

  /**
   * 2. Add a new driver to operator's saved list
   */
  async addOperatorDriver(operatorId, driverData) {
    try {
      const { name, phone, email, avatar, notes } = driverData;
      if (!phone) throw new BadRequestError("Driver phone number is required");

      let driver = await SubUserDetail.findOne({
        phone,
        operator: operatorId,
      });

      if (driver) {
        if (name) driver.name = name;
        if (email) driver.email = email;
        if (avatar) driver.avatar = avatar;
        if (notes) driver.notes = notes;
        driver.status = "active";
        await driver.save();
      } else {
        driver = await SubUserDetail.create({
          operator: operatorId,
          name: name || "",
          phone,
          email: email || "",
          avatar: avatar || "",
          notes: notes || "",
          status: "active",
        });
      }

      return driver;
    } catch (error) {
      logger.error("addOperatorDriver error:", error);
      throw error;
    }
  }

  /**
   * Send / Resend sign-in and job dispatch request to driver via SMS & email
   */
  async sendDriverInvite(operatorId, { driverId }) {
    try {
      if (!driverId) throw new BadRequestError("Driver ID is required");

      const driver = await SubUserDetail.findById(driverId);
      if (!driver) throw new NotFoundError("Driver not found");

      // Check if driver has an existing assignment for this operator
      const recentAssign = await AssignOrder.findOne({
        assignBy: operatorId,
        subUserDetail: driver._id,
      }).sort({ createdAt: -1 });

      const link = recentAssign
        ? `https://api.binsapp.ai/assign-driver?token=${recentAssign._id}&driverId=${driver._id}`
        : `https://api.binsapp.ai/assign-driver?token=${driver._id}&driverId=${driver._id}`;

      const driverName = driver.name || "Driver";
      const smsMessage = `Hello ${driverName}, your fleet operator has sent you an access link to the BINS Driver Portal. View your route and assigned jobs here: ${link}`;

      const notifications = [];
      if (driver.phone) {
        notifications.push(
          this.sendMessage(smsMessage, driver.phone).catch((err) =>
            logger.warn("Failed to send driver invite SMS:", err.message),
          ),
        );
      }
      if (driver.email) {
        notifications.push(
          sendEmail({
            to: driver.email,
            subject: "Fleet Driver Portal Access - BINS APP",
            html: `
              <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 24px; border: 1px solid #e2e8f0; border-radius: 14px; background: #ffffff;">
                <h2 style="color: #0f172a; margin-top: 0; font-size: 18px;">Fleet Driver Portal Access</h2>
                <p style="color: #475569; font-size: 14px; line-height: 1.5;">Hello <strong>${driverName}</strong>,</p>
                <p style="color: #475569; font-size: 14px; line-height: 1.5;">Your fleet operator has invited you to access the <strong>BINS Driver Portal</strong>. Tap the button below to view your route assignments, directions, and job updates:</p>
                <div style="margin: 24px 0;">
                  <a href="${link}" style="background-color: #11ba41; color: #ffffff; padding: 12px 24px; text-decoration: none; border-radius: 10px; font-weight: bold; font-size: 14px; display: inline-block;">Access Driver Portal</a>
                </div>
                <p style="color: #94a3b8; font-size: 12px; margin-top: 24px;">Direct portal link: <a href="${link}" style="color: #11ba41;">${link}</a></p>
              </div>
            `,
          }).catch((err) =>
            logger.warn("Failed to send driver invite email:", err.message),
          ),
        );
      }

      await Promise.allSettled(notifications);

      driver.lastInviteSentAt = new Date();
      driver.inviteSentCount = (driver.inviteSentCount || 0) + 1;
      driver.lastInviteLink = link;
      await driver.save();

      return {
        message: `Sign-in request sent successfully to ${driver.phone}`,
        driverId: driver._id,
        phone: driver.phone,
        link,
        lastInviteSentAt: driver.lastInviteSentAt,
      };
    } catch (error) {
      logger.error("sendDriverInvite error:", error);
      throw error;
    }
  }

  /**
   * 3. Assign Driver to Order (Options: existing driver, do it myself, or add new)
   */
  async assignDriverToOrder(
    operatorId,
    {
      orderId,
      driverId,
      driverType = "driver", // "driver" | "self"
      newDriverData = null,
      workflowType = "delivery", // "delivery" | "pickup" | "swap"
      autoDispatch = false,
      unitNumber = "",
    },
  ) {
    try {
      const order = await Order.findOne({
        _id: orderId,
        to_id: operatorId,
      }).populate(["user", "to_id", "dumbster", "dustbin"]);

      if (!order) throw new NotFoundError("Order not found or unauthorized");
      if (order.status !== "accepted") {
        throw new BadRequestError(
          "Cannot assign driver to an unaccepted order",
        );
      }

      let assignedDriverDoc = null;
      let driverName = "";
      let driverPhone = "";
      let driverEmail = "";

      if (driverType === "self") {
        driverName = order.to_id?.name || "Owner/Operator";
        driverPhone = order.to_id?.phone || "";
        driverEmail = order.to_id?.email || "";
      } else if (newDriverData && !driverId) {
        assignedDriverDoc = await this.addOperatorDriver(
          operatorId,
          newDriverData,
        );
        driverName = assignedDriverDoc.name || assignedDriverDoc.phone;
        driverPhone = assignedDriverDoc.phone;
        driverEmail = assignedDriverDoc.email || "";
      } else if (driverId) {
        assignedDriverDoc = await SubUserDetail.findById(driverId);
        if (!assignedDriverDoc)
          throw new NotFoundError("Selected driver not found");
        driverName = assignedDriverDoc.name || assignedDriverDoc.phone;
        driverPhone = assignedDriverDoc.phone;
        driverEmail = assignedDriverDoc.email || "";
      } else {
        throw new BadRequestError("Driver details required for assignment");
      }

      const assignedAt = new Date();

      if (workflowType === "pickup") {
        if (!order.pickupWorkflow) order.pickupWorkflow = {};
        order.pickupWorkflow.assignedDriver = assignedDriverDoc?._id || null;
        order.pickupWorkflow.assignedDriverType = driverType;
        order.pickupWorkflow.assignedDriverName = driverName;
        order.pickupWorkflow.assignedDriverPhone = driverPhone;
        order.pickupWorkflow.assignedAt = assignedAt;
        order.pickupWorkflow.status = "assigned";
      } else {
        if (!order.deliveryWorkflow) order.deliveryWorkflow = {};
        order.deliveryWorkflow.assignedDriver = assignedDriverDoc?._id || null;
        order.deliveryWorkflow.assignedDriverType = driverType;
        order.deliveryWorkflow.assignedDriverName = driverName;
        order.deliveryWorkflow.assignedDriverPhone = driverPhone;
        if (unitNumber) {
          order.deliveryWorkflow.unitNumber = unitNumber;
        }
        order.deliveryWorkflow.assignedAt = assignedAt;
        order.deliveryWorkflow.status = "assigned";
      }

      // Maintain legacy AssignOrder linkage when assigned to an external driver
      if (assignedDriverDoc) {
        const existingAssign = await AssignOrder.findOne({
          orderId: order._id,
          subUserDetail: assignedDriverDoc._id,
        });

        if (existingAssign) {
          existingAssign.status = "assigned";
          existingAssign.assignmentType = workflowType;
          existingAssign.driverType = driverType;
          existingAssign.timeline.push({
            event: `Driver assigned for ${workflowType}`,
            timestamp: assignedAt,
          });
          await existingAssign.save();
          order.assignOrder = existingAssign._id;
        } else {
          const newAssign = await AssignOrder.create({
            subUserDetail: assignedDriverDoc._id,
            orderId: order._id,
            assignBy: operatorId,
            assignmentType: workflowType,
            driverType,
            status: "assigned",
            timeline: [
              {
                event: `Driver assigned for ${workflowType}`,
                timestamp: assignedAt,
              },
            ],
          });
          order.assignOrder = newAssign._id;
        }
      }

      await order.save();

      await OrderTimeline.create({
        order: order._id,
        orderDeatil: order,
        message: `Driver ${driverName} assigned for ${workflowType}.`,
      });

      const assignLinkId = order.assignOrder || order._id;
      const assignLink = `https://api.binsapp.ai/assign-driver?token=${assignLinkId}`;

      if (assignedDriverDoc) {
        assignedDriverDoc.lastInviteSentAt = new Date();
        assignedDriverDoc.inviteSentCount = (assignedDriverDoc.inviteSentCount || 0) + 1;
        assignedDriverDoc.lastInviteLink = assignLink;
        await assignedDriverDoc.save();
      }

      const notifications = [];

      if (driverPhone) {
        notifications.push(
          this.sendMessage(
            `You've been assigned a new order. Tap the link below to view the details and start your route: ${assignLink}`,
            driverPhone,
          ).catch((err) =>
            logger.warn("Failed to send driver assignment SMS:", err.message),
          ),
        );
      }

      if (driverEmail) {
        notifications.push(
          sendEmail({
            to: driverEmail,
            subject: "New Order Assigned - BINS APP",
            html: orderAssignedDriverTemplate({
              assignLink,
              driverName,
              orderNumber: order._id?.toString()?.slice(-6)?.toUpperCase(),
              serviceType: order.service_type || "Bin Service",
              address: order.address || "",
              deliveryDate: order.start_date
                ? new Date(order.start_date).toLocaleDateString("en-US", {
                    month: "short",
                    day: "numeric",
                    year: "numeric",
                  })
                : "",
            }),
          }).catch((err) =>
            logger.warn("Failed to send driver assignment email:", err.message),
          ),
        );
      }

      if (notifications.length > 0) {
        await Promise.allSettled(notifications);
      }
      if (autoDispatch) {
        await this.dispatchJob(operatorId, {
          orderId: order._id,
          workflowType,
        });
      }

      // Real-time notification to operator desktop and mobile
      const operatorSocket = connectedUsers.get(operatorId.toString());
      if (operatorSocket) {
        io.to(operatorSocket).emit("order-driver-assigned", {
          success: true,
          orderId: order._id,
          workflowType,
          driver: {
            driverId: assignedDriverDoc?._id || null,
            driverType,
            driverName,
            driverPhone,
          },
          order: forProviderSocket(formatOrderPayload(order, PRICING_ROLES.OWNER)),
        });
      }

      return {
        order: forProviderSocket(formatOrderPayload(order, PRICING_ROLES.OWNER)),
        assignLink,
      };
    } catch (error) {
      logger.error("assignDriverToOrder error:", error);
      throw error;
    }
  }

  /**
   * 4. Dispatch Job to Assigned Driver
   */
  async dispatchJob(operatorId, { orderId, workflowType = "delivery" }) {
    try {
      const order = await Order.findOne({
        _id: orderId,
        to_id: operatorId,
      }).populate(["user", "to_id", "dumbster", "dustbin", "assignOrder"]);

      if (!order) throw new NotFoundError("Order not found or unauthorized");

      const dispatchedAt = new Date();
      const wf =
        workflowType === "pickup"
          ? order.pickupWorkflow
          : order.deliveryWorkflow;

      if (!wf || wf.status === "unassigned") {
        throw new BadRequestError("Please assign a driver before dispatching");
      }

      wf.status = "dispatched";
      wf.dispatchedAt = dispatchedAt;
      await order.save();

      if (order.assignOrder) {
        await AssignOrder.findByIdAndUpdate(order.assignOrder, {
          status: "dispatched",
          $push: {
            timeline: {
              event: `Job dispatched for ${workflowType}`,
              timestamp: dispatchedAt,
            },
          },
        });
      }

      await OrderTimeline.create({
        order: order._id,
        orderDeatil: order,
        message: `Order dispatched for ${workflowType} to ${wf.assignedDriverName}.`,
      });

      const driverPayload = driverSafeOrder(formatOrderPayload(order, PRICING_ROLES.DRIVER));

      // If assigned to SubUserDetail driver, send notification and socket event
      if (wf.assignedDriver) {
        const driverDoc = await SubUserDetail.findById(
          wf.assignedDriver,
        ).lean();
        const driverSocket = connectedUsers.get(wf.assignedDriver.toString());

        if (driverSocket) {
          io.to(driverSocket).emit("driver:job-dispatched", {
            success: true,
            orderId: order._id,
            workflowType,
            job: driverPayload,
          });
        }

        if (driverDoc?.fcmtoken) {
          await sendNotification({
            user: operatorId.toString(),
            to_id: driverDoc._id.toString(),
            type: "driver_assignment",
            title: `New ${workflowType === "pickup" ? "Pickup" : "Delivery"} Job Dispatched`,
            description: `Order #${order.orderNumber || order._id.toString().slice(-6)} dispatched to you at ${order.address}`,
            fcmtoken: driverDoc.fcmtoken,
            order: order._id.toString(),
            noti: true,
            metadata: {
              orderId: order._id.toString(),
              workflowType,
            },
          });
        }

        if (driverDoc?.phone) {
          const driverLink = `https://api.binsapp.ai/assign-driver?token=${order.assignOrder || order._id}`;
          this.sendMessage(
            `BINS APP: You have been dispatched a new ${workflowType} job at ${order.address}. View job: ${driverLink}`,
            driverDoc.phone,
          ).catch((e) =>
            logger.warn("Driver SMS dispatch notice failed:", e.message),
          );
        }
      }

      // Notify operator
      const operatorSocket = connectedUsers.get(operatorId.toString());
      if (operatorSocket) {
        io.to(operatorSocket).emit("order-dispatched", {
          success: true,
          orderId: order._id,
          workflowType,
          order: forProviderSocket(formatOrderPayload(order, PRICING_ROLES.OWNER)),
        });
      }

      return forProviderSocket(formatOrderPayload(order, PRICING_ROLES.OWNER));
    } catch (error) {
      logger.error("dispatchJob error:", error);
      throw error;
    }
  }

  /**
   * 5. Change Driver (Reassignment)
   */
  async changeDriver(
    operatorId,
    {
      orderId,
      newDriverId,
      driverType = "driver",
      newDriverData = null,
      workflowType = "delivery",
      reason = "",
    },
  ) {
    try {
      const order = await Order.findOne({
        _id: orderId,
        to_id: operatorId,
      });

      if (!order) throw new NotFoundError("Order not found or unauthorized");

      const wf =
        workflowType === "pickup"
          ? order.pickupWorkflow
          : order.deliveryWorkflow;
      const previousDriverId = wf?.assignedDriver;
      const previousDriverName = wf?.assignedDriverName;

      // Notify former driver of revoked assignment
      if (previousDriverId) {
        const formerDriverSocket = connectedUsers.get(
          previousDriverId.toString(),
        );
        if (formerDriverSocket) {
          io.to(formerDriverSocket).emit("driver:assignment-removed", {
            success: true,
            orderId: order._id,
            workflowType,
            message: "This job has been reassigned by the dispatcher.",
          });
        }
      }

      // Assign new driver & dispatch
      const updatedOrder = await this.assignDriverToOrder(operatorId, {
        orderId,
        driverId: newDriverId,
        driverType,
        newDriverData,
        workflowType,
        autoDispatch: true,
      });

      await OrderTimeline.create({
        order: order._id,
        orderDeatil: order,
        message: `Driver changed from ${previousDriverName || "None"} to ${updatedOrder.deliveryWorkflow?.assignedDriverName || "new driver"}${reason ? ` (${reason})` : ""}.`,
      });

      return updatedOrder;
    } catch (error) {
      logger.error("changeDriver error:", error);
      throw error;
    }
  }

  /**
   * 6. Get Scoped Job Details for Driver
   */
  async getDriverJobDetails(driverId, orderId) {
    try {
      await assertDriverOrderAccess(driverId, orderId, { step: "view" });
      const order = await Order.findById(orderId)
        .populate([
          { path: "user", select: DRIVER_CUSTOMER_FIELDS },
          "dumbster",
          "dustbin",
          "portaPotty",
          "junkRemoval",
          "treeRemoval",
        ])
        .lean();

      if (!order) throw new NotFoundError("Job not found");

      return driverSafeOrder(formatOrderPayload(order, PRICING_ROLES.DRIVER));
    } catch (error) {
      logger.error("getDriverJobDetails error:", error);
      throw error;
    }
  }

  /**
   * 7. Driver Workflow: En Route
   */
  async driverEnRoute(
    driverUserId,
    { orderId, workflowType = "delivery", currentlat, currentlng },
  ) {
    try {
      await assertDriverOrderAccess(driverUserId, orderId, {
        step: workflowType === "pickup" ? "pickup" : "delivery",
      });
      const order = await Order.findById(orderId)
        .populate("user")
        .populate("to_id");

      if (!order) throw new NotFoundError("Order not found");

      const enRouteAt = new Date();
      order.onway = true;

      if (workflowType === "pickup") {
        if (!order.pickupWorkflow) order.pickupWorkflow = {};
        order.pickupWorkflow.status = "en_route";
        order.pickupWorkflow.enRouteAt = enRouteAt;
      } else {
        if (!order.deliveryWorkflow) order.deliveryWorkflow = {};
        order.deliveryWorkflow.status = "en_route";
        order.deliveryWorkflow.enRouteAt = enRouteAt;
      }

      await order.save();

      if (order.assignOrder) {
        await AssignOrder.findByIdAndUpdate(order.assignOrder, {
          status: "en_route",
          $push: {
            timeline: {
              event: `Driver EN ROUTE for ${workflowType}`,
              timestamp: enRouteAt,
              location:
                currentlat && currentlng
                  ? { type: "Point", coordinates: [currentlng, currentlat] }
                  : undefined,
            },
          },
        });
      }

      const onwayCopy = orderMessages.onTheWay({
        customerName: order.user?.name,
        providerName: order.to_id?.name,
        serviceType: order.service_type,
        order,
      });

      await OrderTimeline.create({
        order: order._id,
        orderDeatil: order,
        ...timelineEntry(onwayCopy),
      });

      // Real-time events to customer and operator
      const customerSocket = connectedUsers.get(order.user?._id?.toString());
      if (customerSocket) {
        io.to(customerSocket).emit("onway-order-rentee", {
          success: true,
          orderId: order._id,
          order: forCustomerSocket(formatOrderPayload(order, PRICING_ROLES.CUSTOMER)),
          title: onwayCopy.customer.title,
          message: onwayCopy.customer.description,
        });
      }

      const operatorSocket = connectedUsers.get(order.to_id?._id?.toString());
      if (operatorSocket) {
        io.to(operatorSocket).emit("driver-en-route-renter", {
          success: true,
          orderId: order._id,
          workflowType,
          order: forProviderSocket(formatOrderPayload(order, PRICING_ROLES.OWNER)),
        });
      }

      if (order.user?.fcmtoken) {
        sendNotification({
          user: order.to_id?._id?.toString() || "",
          to_id: order.user._id.toString(),
          title: onwayCopy.customer.title,
          description: onwayCopy.customer.description,
          fcmtoken: order.user.fcmtoken,
          type: "order",
          order: order._id.toString(),
          noti: true,
        }).catch((e) =>
          logger.warn("Customer en-route notification failed:", e.message),
        );
      }

      return driverSafeOrder(formatOrderPayload(order, PRICING_ROLES.DRIVER));
    } catch (error) {
      logger.error("driverEnRoute error:", error);
      throw error;
    }
  }

  /**
   * 8. Driver Workflow: Arrived
   */
  async driverArrived(
    driverUserId,
    { orderId, workflowType = "delivery", currentlat, currentlng },
  ) {
    try {
      await assertDriverOrderAccess(driverUserId, orderId, {
        step: workflowType === "pickup" ? "pickup" : "delivery",
      });
      const order = await Order.findById(orderId)
        .populate("user")
        .populate("to_id");

      if (!order) throw new NotFoundError("Order not found");

      const arrivedAt = new Date();
      const coordinates =
        currentlng && currentlat
          ? [Number(currentlng), Number(currentlat)]
          : [0, 0];

      if (workflowType === "pickup") {
        if (!order.pickupWorkflow) order.pickupWorkflow = {};
        order.pickupWorkflow.status = "arrived";
        order.pickupWorkflow.arrivedAt = arrivedAt;
        order.pickupWorkflow.arrivalLocation = { type: "Point", coordinates };
      } else {
        if (!order.deliveryWorkflow) order.deliveryWorkflow = {};
        order.deliveryWorkflow.status = "arrived";
        order.deliveryWorkflow.arrivedAt = arrivedAt;
        order.deliveryWorkflow.arrivalLocation = { type: "Point", coordinates };
      }

      await order.save();

      if (order.assignOrder) {
        await AssignOrder.findByIdAndUpdate(order.assignOrder, {
          status: "arrived",
          $push: {
            timeline: {
              event: `Driver ARRIVED at jobsite for ${workflowType}`,
              timestamp: arrivedAt,
              location: { type: "Point", coordinates },
            },
          },
        });
      }

      await OrderTimeline.create({
        order: order._id,
        orderDeatil: order,
        message: `Driver arrived at jobsite for ${workflowType}.`,
      });

      const operatorSocket = connectedUsers.get(order.to_id?._id?.toString());
      if (operatorSocket) {
        io.to(operatorSocket).emit("driver-arrived-renter", {
          success: true,
          orderId: order._id,
          workflowType,
          arrivalLocation: { coordinates },
          order: forProviderSocket(formatOrderPayload(order, PRICING_ROLES.OWNER)),
        });
      }

      return driverSafeOrder(formatOrderPayload(order, PRICING_ROLES.DRIVER));
    } catch (error) {
      logger.error("driverArrived error:", error);
      throw error;
    }
  }

  /**
   * 9. Driver Workflow: Upload Delivery Proof Photos & Notes
   */
  async uploadDeliveryProof(
    driverUserId,
    {
      orderId,
      deliveryPhotos = [],
      deliveryNotes = "",
      unitNumber = "",
      currentlat,
      currentlng,
    },
  ) {
    try {
      await assertDriverOrderAccess(driverUserId, orderId);
      const order = await Order.findById(orderId);
      if (!order) throw new NotFoundError("Order not found");

      const photos = Array.isArray(deliveryPhotos)
        ? deliveryPhotos
        : deliveryPhotos
          ? [deliveryPhotos]
          : [];
      if (!photos.filter(Boolean).length) {
        throw new BadRequestError("Add at least one delivery photo.");
      }

      if (!order.deliveryWorkflow) order.deliveryWorkflow = {};
      const existingPhotos = order.deliveryWorkflow.deliveryPhotos || [];
      order.deliveryWorkflow.deliveryPhotos = Array.from(
        new Set([...existingPhotos, ...photos]),
      );
      if (deliveryNotes) order.deliveryWorkflow.deliveryNotes = deliveryNotes;
      if (unitNumber) order.deliveryWorkflow.unitNumber = unitNumber;

      if (photos.length > 0) {
        order.dropoffimage = photos[0];
      }

      await order.save();

      if (order.assignOrder) {
        await AssignOrder.findByIdAndUpdate(order.assignOrder, {
          $push: {
            timeline: {
              event: "Delivery proof photos and notes uploaded",
              timestamp: new Date(),
              photos,
              notes: deliveryNotes,
            },
          },
        });
      }

      return driverSafeOrder(formatOrderPayload(order, PRICING_ROLES.DRIVER));
    } catch (error) {
      logger.error("uploadDeliveryProof error:", error);
      throw error;
    }
  }

  /**
   * 10. Driver Workflow: Complete Delivery
   */
  async completeDelivery(driverUserId, { orderId }) {
    try {
      await assertDriverOrderAccess(driverUserId, orderId);
      const order = await Order.findById(orderId)
        .populate("user")
        .populate("to_id")
        .populate("dumbster")
        .populate("dustbin");

      if (!order) throw new NotFoundError("Order not found");

      const wf = order.deliveryWorkflow;
      const hasProof =
        (wf?.deliveryPhotos && wf.deliveryPhotos.length > 0) ||
        order.dropoffimage;

      if (!hasProof) {
        throw new BadRequestError(
          "Delivery proof photo is required before completing delivery",
        );
      }

      const deliveredAt = new Date();
      order.deliveryWorkflow.status = "delivered";
      order.deliveryWorkflow.deliveredAt = deliveredAt;
      await order.save();

      if (order.assignOrder) {
        await AssignOrder.findByIdAndUpdate(order.assignOrder, {
          status: "delivered",
          $push: {
            timeline: {
              event: "DELIVERY COMPLETED",
              timestamp: deliveredAt,
            },
          },
        });
      }

      await OrderTimeline.create({
        order: order._id,
        orderDeatil: order,
        message: "Delivery drop-off completed successfully.",
      });

      // Real-time broadcasts
      const operatorSocket = connectedUsers.get(order.to_id?._id?.toString());
      if (operatorSocket) {
        io.to(operatorSocket).emit("dropoff-order-renter", {
          success: true,
          orderId: order._id,
          order: forProviderSocket(formatOrderPayload(order, PRICING_ROLES.OWNER)),
          message: "Delivery completed successfully.",
        });
      }

      const customerSocket = connectedUsers.get(order.user?._id?.toString());
      if (customerSocket) {
        io.to(customerSocket).emit("dropoff-order-rentee", {
          success: true,
          orderId: order._id,
          order: forCustomerSocket(formatOrderPayload(order, PRICING_ROLES.CUSTOMER)),
          message: "Bins has arrived, your dumpster has been dropped off.",
        });
      }

      if (order.user?.fcmtoken) {
        sendNotification({
          user: order.to_id?._id?.toString() || "",
          to_id: order.user._id.toString(),
          title: "Dumpster Delivered",
          description: "Your dumpster has been placed and is ready for use.",
          fcmtoken: order.user.fcmtoken,
          type: "order",
          order: order._id.toString(),
          noti: true,
        }).catch((e) =>
          logger.warn("Customer delivery notification failed:", e.message),
        );
      }

      return driverSafeOrder(formatOrderPayload(order, PRICING_ROLES.DRIVER));
    } catch (error) {
      logger.error("completeDelivery error:", error);
      throw error;
    }
  }

  /**
   * 11. Driver Workflow: Report Issue on Pickup
   */
  async reportPickupIssue(
    driverUserId,
    { orderId, issueType, notes, photos = [] },
  ) {
    try {
      await assertDriverOrderAccess(driverUserId, orderId, { step: "pickup" });
      const order = await Order.findById(orderId)
        .populate("user")
        .populate("to_id");

      if (!order) throw new NotFoundError("Order not found");

      const issueObj = {
        issueType: issueType || "General Issue",
        notes: notes || "",
        photos: Array.isArray(photos) ? photos : [photos],
        reportedAt: new Date(),
      };

      if (!order.pickupWorkflow) order.pickupWorkflow = {};
      const existingIssues = order.pickupWorkflow.issues || [];
      order.pickupWorkflow.issues = [...existingIssues, issueObj];

      await order.save();

      await OrderTimeline.create({
        order: order._id,
        orderDeatil: order,
        message: `Pickup issue reported: ${issueObj.issueType} - ${issueObj.notes}`,
      });

      const operatorSocket = connectedUsers.get(order.to_id?._id?.toString());
      if (operatorSocket) {
        io.to(operatorSocket).emit("pickup-issue-reported", {
          success: true,
          orderId: order._id,
          issue: issueObj,
          order: forProviderSocket(formatOrderPayload(order, PRICING_ROLES.OWNER)),
        });
      }

      return driverSafeOrder(formatOrderPayload(order, PRICING_ROLES.DRIVER));
    } catch (error) {
      logger.error("reportPickupIssue error:", error);
      throw error;
    }
  }

  /**
   * 12. Driver Workflow: Upload Pickup Proof (Before & After)
   */
  async uploadPickupProof(
    driverUserId,
    {
      orderId,
      beforePickupPhotos = [],
      afterPickupPhotos = [],
      pickupNotes = "",
      currentlat,
      currentlng,
    },
  ) {
    try {
      await assertDriverOrderAccess(driverUserId, orderId, { step: "pickup" });
      const order = await Order.findById(orderId);
      if (!order) throw new NotFoundError("Order not found");

      const before = Array.isArray(beforePickupPhotos)
        ? beforePickupPhotos
        : [beforePickupPhotos];
      const after = Array.isArray(afterPickupPhotos)
        ? afterPickupPhotos
        : [afterPickupPhotos];
      if (![...before, ...after].filter(Boolean).length) {
        throw new BadRequestError("Add at least one pickup photo.");
      }

      if (!order.pickupWorkflow) order.pickupWorkflow = {};
      const existingBefore = order.pickupWorkflow.beforePickupPhotos || [];
      const existingAfter = order.pickupWorkflow.afterPickupPhotos || [];
      order.pickupWorkflow.beforePickupPhotos = Array.from(
        new Set([...existingBefore, ...before]),
      );
      order.pickupWorkflow.afterPickupPhotos = Array.from(
        new Set([...existingAfter, ...after]),
      );
      if (pickupNotes) order.pickupWorkflow.pickupNotes = pickupNotes;

      await order.save();

      return driverSafeOrder(formatOrderPayload(order, PRICING_ROLES.DRIVER));
    } catch (error) {
      logger.error("uploadPickupProof error:", error);
      throw error;
    }
  }

  /**
   * 13. Driver Workflow: Complete Pickup
   */
  async completePickup(driverUserId, { orderId }) {
    try {
      await assertDriverOrderAccess(driverUserId, orderId, { step: "pickup" });
      const order = await Order.findById(orderId);
      if (!order) throw new NotFoundError("Order not found");

      const pickedUpAt = new Date();
      order.pickupWorkflow.status = "picked_up";
      order.pickupWorkflow.pickedUpAt = pickedUpAt;
      await order.save();

      // Overage-hold orders close only after the provider picks
      // "No overage" or uploads the scale ticket on Complete Job.
      if (requiresCompletionChoice(order)) {
        notifyCommercialParties({
          actorId: driverUserId,
          operator: order.to_id,
          type: "complete_job_required",
          title: "Picked up — finish Complete Job",
          description:
            "The dumpster was picked up. Open the job and choose “No overage” or upload the disposal scale ticket to close it.",
          orderId: order._id.toString(),
          metadata: { action: "complete_job_required" },
          notifyAdmin: false,
        }).catch(() => {});
        return {
          ...driverSafeOrder(formatOrderPayload(order, PRICING_ROLES.DRIVER)),
          awaitingCompletionChoice: true,
        };
      }

      // Trigger full order completion and financial settlement
      return await this.completeOrderAssignUser(orderId, order.to_id);
    } catch (error) {
      logger.error("completePickup error:", error);
      throw error;
    }
  }

  /**
   * 14. Driver Workflow: Complete Dumpster Swap
   */
  async completeSwap(
    driverUserId,
    {
      orderId,
      existingUnitPhotos = [],
      replacementUnitNumber = "",
      replacementPhotos = [],
      swapNotes = "",
    },
  ) {
    try {
      await assertDriverOrderAccess(driverUserId, orderId);
      const order = await Order.findById(orderId);
      if (!order) throw new NotFoundError("Order not found");

      const existingPhotos = Array.isArray(existingUnitPhotos)
        ? existingUnitPhotos
        : [existingUnitPhotos];
      const newPhotos = Array.isArray(replacementPhotos)
        ? replacementPhotos
        : [replacementPhotos];

      order.swapWorkflow = {
        existingUnitPhotos: existingPhotos,
        replacementUnitNumber: replacementUnitNumber || "",
        replacementPhotos: newPhotos,
        swapNotes: swapNotes || "",
        completedAt: new Date(),
      };

      if (order.swapRequest) {
        order.swapRequest.status = "completed";
      }

      await order.save();

      await OrderTimeline.create({
        order: order._id,
        orderDeatil: order,
        message: `Dumpster swap completed. Replacement unit: ${replacementUnitNumber}`,
      });

      return driverSafeOrder(formatOrderPayload(order, PRICING_ROLES.DRIVER));
    } catch (error) {
      logger.error("completeSwap error:", error);
      throw error;
    }
  }

  /**
   * 15. Operator Live Dashboard (All active jobs & drivers summary)
   */
  async getOperatorLiveDashboard(operatorId) {
    try {
      const activeOrders = await Order.find({
        to_id: operatorId,
        status: "accepted",
      })
        .populate(["user", "dumbster", "dustbin", "assignOrder"])
        .sort({ updatedAt: -1 })
        .lean();

      const driversResult = await this.getOperatorDrivers(operatorId);

      const liveJobs = activeOrders.map((o) => {
        let liveStatusText = "UNASSIGNED";
        let assignedDriverName = "Unassigned";

        if (o.pickupWorkflow?.status && o.pickupWorkflow.status !== "none") {
          assignedDriverName = o.pickupWorkflow.assignedDriverName || "Driver";
          liveStatusText = `PICKUP ${o.pickupWorkflow.status.toUpperCase().replace("_", " ")}`;
        } else if (o.deliveryWorkflow?.status) {
          assignedDriverName =
            o.deliveryWorkflow.assignedDriverName ||
            (o.deliveryWorkflow.assignedDriverType === "self"
              ? "OWNER"
              : "Driver");
          liveStatusText = `DELIVERY ${o.deliveryWorkflow.status.toUpperCase().replace("_", " ")}`;
        }

        return {
          orderId: o._id,
          orderNumber: o.orderNumber || o._id.toString().slice(-6),
          service_type: o.service_type,
          customerName: o.user?.name || "Customer",
          address: o.address,
          assignedDriverName,
          liveStatusText,
          deliveryWorkflow: o.deliveryWorkflow,
          pickupWorkflow: o.pickupWorkflow,
          swapWorkflow: o.swapWorkflow,
          order: forProviderSocket(formatOrderPayload(o, PRICING_ROLES.OWNER)),
        };
      });

      return {
        totalActiveJobs: liveJobs.length,
        drivers: driversResult.drivers,
        operator: driversResult.operator,
        liveJobs,
      };
    } catch (error) {
      logger.error("getOperatorLiveDashboard error:", error);
      throw error;
    }
  }
}

export default new AssignOrderService();
