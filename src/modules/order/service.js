import Dustbin from "../../models/Dustbin.js";
import Order from "../../models/Order.js";
import {
  NotFoundError,
  UnauthorizedError,
  BadRequestError,
  ForbiddenError,
} from "../../utils/apiError.js";
import { sendNotification } from "../../utils/notifications.js";
import { sendDispatchAlertToCustomer } from "../../utils/dispatchAlertService.js";
import { io, connectedUsers } from "../../socket/socket.js";
import { refundPayment } from "../../utils/StripePayment.js";
import { getAddonFees, computeSplit } from "../../utils/paymentHold.js";
import { triggerScheduledContractInvoice } from "../../utils/builderOfferBilling.js";
import OrderTimeline from "../../models/OrderTimeline.js";
import { RENTER_STATUS_GROUPS } from "./renterStatusGroups.js";
import {
  buttonTemplate,
  offerAcceptedTemplate,
  orderChangeOfferTemplate,
} from "../../utils/emailTemplate.js";
import JobEvent from "../../models/JobEvent.js";
import { ScoreEngine } from "../scoring/scoreEngine.js";
import User from "../../models/User.js";
import logger from "../../config/logger.js";
import DispatchService from "../../utils/dispatchService.js";
import { cancelOrderExpiry } from "../../utils/orderExpiryService.js";
import orderMessages, { timelineEntry } from "../../utils/orderMessages.js";
import { isDeliveredOnTime } from "../../utils/deliveryTiming.js";
import TransactionModel from "../../models/Transaction.js";
import AdminManualReviewRequest from "../../models/AdminManualReviewRequests.js";
import {
  applyRolePricingToList,
  formatOrderPayload,
  formatTimelineEntries,
  PRICING_ROLES,
} from "../../utils/orderPricing.js";
import {
  applyGrowthPenalty,
  recomputeOperatorGrowth,
} from "../../utils/growthEngine.js";
import mongoose from "mongoose";
import Rating from "../../models/Rating.js";
import JobSites from "../../models/JobSites.js";
import { AssignOrder, SubUserDetail } from "../../models/AssignOrder.js";
import Conversation from "../../models/Conversation.js";
import Message from "../../models/Message.js";
import ProviderLead from "../../models/ProviderLead.js";
import ProviderCustomer from "../../models/ProviderCustomer.js";
import { sendSMS } from "../../utils/sendSMS.js";
import { normalizePhone, phoneLookupVariants } from "../../utils/phone.js";
import { sendAdminEmailToUser } from "../../utils/emailservice.js";
import RecurringRotationResponse from "../../models/RecurringRotationResponse.js";

const projectRecurringRotations = async (orders, rangeStart, rangeEnd, now) => {
  const responseRecords = orders.length
    ? await RecurringRotationResponse.find({
        order: { $in: orders.map((order) => order._id) },
      }).lean()
    : [];
  const responseByKey = new Map(
    responseRecords.map((record) => [
      `${String(record.order)}:${record.loadNumber}`,
      record,
    ]),
  );
  const dayMs = 24 * 60 * 60 * 1000;
  const latestByContract = new Map();

  for (const order of orders) {
    const meta = order.metadata || {};
    const offer = order.builderOffer || {};
    const cadenceDays = Number(meta.exchangeEveryDays || offer.exchangeEveryDays);
    const nextExchangeAt = meta.nextExchangeAt ? new Date(meta.nextExchangeAt) : null;
    if (
      order.status !== "accepted" ||
      (meta.exchangeMode || offer.exchangeMode) !== "automatic" ||
      offer.rotationsPaused ||
      !Number.isFinite(cadenceDays) ||
      cadenceDays < 1 ||
      !nextExchangeAt ||
      Number.isNaN(nextExchangeAt.getTime())
    ) {
      continue;
    }

    const sequence = Math.max(1, Number(order.loadSequenceNumber || meta.loadSequenceNumber) || 1);
    const configuredLoadCap = Number(
      meta.estimatedLoads ||
        offer.estimatedLoads ||
        (Number(order.estimatedLoads) > sequence ? order.estimatedLoads : 0),
    );
    const maxLoads =
      Number.isFinite(configuredLoadCap) && configuredLoadCap > 0
        ? configuredLoadCap
        : null;
    if (maxLoads && sequence >= maxLoads) continue;

    const size = order.commercialSize || order.dumbster?.size || "";
    const contractKey = `${String(offer._id || meta.builderOfferId || order._id)}:${String(order.jobSite?._id || order.jobSite || "site")}:${size}`;
    const previous = latestByContract.get(contractKey);
    if (!previous || sequence > previous.sequence) {
      latestByContract.set(contractKey, {
        order,
        offer,
        meta,
        sequence,
        maxLoads,
        cadenceDays,
        nextExchangeAt,
        size,
      });
    }
  }

  const events = [];
  for (const item of latestByContract.values()) {
    const { order, offer, meta, sequence, maxLoads, cadenceDays, nextExchangeAt, size } = item;
    const cadenceMs = cadenceDays * dayMs;
    const currentRotationResponse = responseByKey.get(
      `${String(order._id)}:${sequence + 1}`,
    );
    const hasUnresolvedCurrentRotation =
      currentRotationResponse &&
      currentRotationResponse.status !== "completed";
    const firstOccurrence = hasUnresolvedCurrentRotation
      ? 0
      : Math.max(
          0,
          Math.ceil(
            (rangeStart.getTime() - nextExchangeAt.getTime()) / cadenceMs,
          ),
        );
    const lastOccurrence = Math.floor(
      (rangeEnd.getTime() - nextExchangeAt.getTime()) / cadenceMs,
    );
    const firstLoadNumber = sequence + 1 + firstOccurrence;
    const lastLoadNumber = Math.min(
      sequence + 1 + lastOccurrence,
      maxLoads || Number.POSITIVE_INFINITY,
    );
    for (let loadNumber = firstLoadNumber; loadNumber <= lastLoadNumber; loadNumber += 1) {
      const date = new Date(
        nextExchangeAt.getTime() +
          (loadNumber - sequence - 1) * cadenceMs,
      );

      const dateIso = date.toISOString();
      const rotationResponse =
        responseByKey.get(`${String(order._id)}:${loadNumber}`) || null;
      const companyName = order.company?.companyName || "";
      const customerName =
        order.user?.name ||
        order.user?.comp_name ||
        companyName ||
        "Customer";
      const assetTitle = size ? `${size} Yard Dumpster` : "Recurring Dumpster Swap";
      events.push({
        id: `projected-${String(order._id)}-load-${loadNumber}`,
        orderId: order._id,
        orderNumber: order.orderNumber || String(order._id).slice(-6).toUpperCase(),
        title: `Auto-Swap #${loadNumber}/${maxLoads || "ongoing"} — ${assetTitle} (${customerName})`,
        assetTitle: `Projected Swap #${loadNumber}${maxLoads ? ` of ${maxLoads}` : ""}`,
        service_type: "Dumpster",
        status: "scheduled_rotation",
        isProjectedRotation: true,
        loadSequenceNumber: loadNumber,
        rotationResponseStatus:
          loadNumber === sequence + 1
            ? rotationResponse?.status || "pending"
            : "future",
        rotationRespondedAt: rotationResponse?.respondedAt || null,
        canRespond:
          loadNumber === sequence + 1 &&
          rotationResponse?.status !== "completed",
        estimatedLoads: maxLoads,
        startDate: dateIso,
        endDate: dateIso,
        validDate: dateIso,
        numDays: cadenceDays,
        isMultiDay: false,
        isOverdue: false,
        daysRemaining: Math.ceil((date - now) / dayMs),
        readyToPickup: false,
        amount: 0,
        price: 0,
        address: order.address || "",
        location: order.location,
        customer: {
          id: order.user?._id,
          name: customerName,
          phone: order.user?.phone || "",
          email: order.user?.email || "",
          avatar: order.user?.avatar || "",
          profilePicture: order.user?.profilePicture || "",
        },
        company: {
          id: order.company?._id || order.company || null,
          name: companyName || "Commercial company",
        },
        driver: order.assignOrder?.subUserDetail
          ? {
              id: order.assignOrder.subUserDetail._id,
              name: order.assignOrder.subUserDetail.name,
              phone: order.assignOrder.subUserDetail.phone,
              avatar: order.assignOrder.subUserDetail.avatar,
              status: order.assignOrder.status,
              assignmentType: order.assignOrder.assignmentType,
            }
          : null,
        assignOrderId: order.assignOrder?._id || null,
        provider: {
          id: order.to_id?._id || order.to_id || null,
          name: order.to_id?.comp_name || order.to_id?.name || "Provider",
          comp_name: order.to_id?.comp_name || "",
        },
        builderOffer: {
          id: offer._id || meta.builderOfferId || null,
          title: offer.title || meta.offerTitle || "",
          exchangeEveryDays: cadenceDays,
          estimatedLoads: maxLoads,
        },
        rawOrder: order,
      });
    }
  }
  return events;
};

class OrderService {
  async fetchrequestOrder(
    query,
    page = 1,
    limit = 10,
    role = PRICING_ROLES.CUSTOMER,
  ) {
    const safePage = Math.max(1, parseInt(page) || 1);
    const safeLimit = Math.max(1, parseInt(limit) || 10);

    const basePopulate = [
      {
        path: "user",
        select: "name comp_name email phone profilePicture address location",
      },
      {
        path: "to_id",
        select:
          "name comp_name email phone profilePicture rating total_reviews location address stripe_connect_id",
      },
      {
        path: "dumbster",
        select: "name size price tons overagePerTon weight image",
      },
      {
        path: "dustbin",
        select: "name size price tons overagePerTon weight image",
      },
      {
        path: "portaPotty",
        select: "name price",
      },
      {
        path: "treeRemoval",
        select: "title price",
      },
      {
        path: "junkRemoval",
        select: "title price",
      },
      {
        path: "jobSite",
        select: "siteName siteAddress streetAddress city state zipCode status user company",
      },
      {
        path: "leadId",
        select:
          "leadNumber status customerInfo estimate placementNotes serviceType dumpsterSize startDate numDays drivewayProtection createdAt",
      },
      {
        path: "assignOrder",
        populate: {
          path: "subUserDetail",
          select: "name phone profilePicture email",
        },
      },
    ];

    if (
      role === PRICING_ROLES.OWNER ||
      role === PRICING_ROLES.PROVIDER ||
      role === "renter"
    ) {
      basePopulate.push(
        {
          path: "userIds",
          select:
            "name comp_name email phone profilePicture rating total_reviews location address",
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
      );
    }

    const [orders, total] = await Promise.all([
      Order.find(query)
        .populate(basePopulate)
        .sort({ _id: -1 })
        .skip((safePage - 1) * safeLimit)
        .limit(safeLimit)
        .lean(),
      Order.countDocuments(query),
    ]);

    if (!orders || orders.length === 0) {
      return {
        orders: [],
        page: safePage,
        limit: safeLimit,
        total: 0,
        currentPage: safePage,
        totalPages: 0,
      };
    }

    return {
      orders: applyRolePricingToList(orders, role),
      page: safePage,
      limit: safeLimit,
      total,
      currentPage: safePage,
      totalPages: Math.ceil(total / safeLimit),
    };
  }

  /**
   * Dedicated fetch for rentee requests (GET /api/order/rentee/request)
   * ONLY this API populates userIds with provider objects.
   */
  async fetchrequestOrderRentee(query, page = 1, limit = 10) {
    const safePage = Math.max(1, parseInt(page) || 1);
    const safeLimit = Math.max(1, parseInt(limit) || 10);

    const basePopulate = [
      {
        path: "user",
        select: "name comp_name email phone profilePicture address location",
      },
      {
        path: "to_id",
        select:
          "name comp_name email phone profilePicture rating total_reviews location address stripe_connect_id",
      },
      {
        path: "dumbster",
        select: "name size price tons overagePerTon weight image",
      },
      {
        path: "dustbin",
        select: "name size price tons overagePerTon weight image",
      },
      {
        path: "portaPotty",
        select: "name price",
      },
      {
        path: "treeRemoval",
        select: "title price",
      },
      {
        path: "junkRemoval",
        select: "title price",
      },
      {
        path: "jobSite",
        select:
          "siteName siteAddress streetAddress city state zipCode status user company",
      },
      {
        path: "leadId",
        select:
          "leadNumber status customerInfo estimate placementNotes serviceType dumpsterSize startDate numDays drivewayProtection createdAt",
      },
      {
        path: "assignOrder",
        populate: {
          path: "subUserDetail",
          select: "name phone profilePicture email",
        },
      },
      {
        path: "userIds",
        select:
          "name comp_name email phone profilePicture rating total_reviews location address role",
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
    ];

    const [orders, total] = await Promise.all([
      Order.find(query)
        .populate(basePopulate)
        .sort({ _id: -1 })
        .skip((safePage - 1) * safeLimit)
        .limit(safeLimit)
        .lean(),
      Order.countDocuments(query),
    ]);

    if (!orders || orders.length === 0) {
      return {
        orders: [],
        page: safePage,
        limit: safeLimit,
        total: 0,
        currentPage: safePage,
        totalPages: 0,
      };
    }

    return {
      orders: applyRolePricingToList(orders, PRICING_ROLES.CUSTOMER),
      page: safePage,
      limit: safeLimit,
      total,
      currentPage: safePage,
      totalPages: Math.ceil(total / safeLimit),
    };
  }
  async renterStats(to_id) {
    try {
      const applications = await Order.find({ to_id })
        .select("amount status price user")
        .lean();

      // Jobs whose customer has deleted their account (own Jobs tab).
      const customerIds = [...new Set(applications.map((a) => String(a.user || "")).filter(Boolean))];
      const deletedIds = new Set(
        (await User.find({ _id: { $in: customerIds }, status: "deleted" }).distinct("_id")).map(String),
      );
      const deletedCustomerJobs = applications.filter(
        (a) => deletedIds.has(String(a.user || "")) && RENTER_STATUS_GROUPS.all.includes(a.status),
      ).length;

      const pendingOrdersList = applications.filter(
        (item) => item.status == "pending",
      );
      const acceptedOrdersList = applications.filter((item) =>
        RENTER_STATUS_GROUPS.accepted.includes(item.status),
      );
      const completeOrdersList = applications.filter(
        (item) => item.status == "completed",
      );
      const cancelledOrdersList = applications.filter((item) =>
        RENTER_STATUS_GROUPS.cancelled.includes(item.status),
      );

      const completedEarnings = completeOrdersList.reduce(
        (a, b) => a + (Number(b.amount) || Number(b.price) || 0),
        0,
      );

      const activeValue = acceptedOrdersList.reduce(
        (a, b) => a + (Number(b.amount) || Number(b.price) || 0),
        0,
      );

      const grossRevenue = completedEarnings + activeValue;

      let userBalance = 0;
      try {
        const userDoc = await User.findById(to_id).select("balance operatorStats").lean();
        if (userDoc) {
          userBalance = Number(userDoc.balance || userDoc?.operatorStats?.totalRevenue || 0);
        }
      } catch {
        // ignore
      }

      const totalEarning =
        completedEarnings > 0
          ? completedEarnings
          : grossRevenue > 0
          ? grossRevenue
          : userBalance;

      return {
        completeOrder: completeOrdersList.length,
        acceptedOrder: acceptedOrdersList.length,
        pendingOrder: pendingOrdersList.length,
        cancelledOrder: cancelledOrdersList.length,
        // Per-tab counts for the provider Jobs page (same groups as the list filter).
        counts: {
          all:
            pendingOrdersList.length +
            acceptedOrdersList.length +
            completeOrdersList.length +
            cancelledOrdersList.length,
          pending: pendingOrdersList.length,
          accepted: acceptedOrdersList.length,
          completed: completeOrdersList.length,
          cancelled: cancelledOrdersList.length,
          deleted_customers: deletedCustomerJobs,
        },
        totalEarning,
        completedEarnings,
        activeValue,
        grossRevenue,
        userBalance,
      };
    } catch (error) {
      throw error;
    }
  }
  static async append() {
    try {
      await Order.updateMany(
        { materialInformation: { $exists: false } },
        { materialInformation: "New Information" },
      );
    } catch (error) {
      throw error;
    }
  }
  async completeOrder(applicationId, userId, status) {
    try {
      const existingOrder = await Order.findOne({
        _id: applicationId,
        status: "accepted",
        to_id: userId,
      });
      if (!existingOrder) {
        throw new NotFoundError("Order not found");
      }
      if (existingOrder.builderOffer) {
        const loadNum =
          Number(
            existingOrder.loadSequenceNumber ||
              existingOrder.metadata?.loadSequenceNumber,
          ) || 1;
        if (existingOrder.awaitingPickupPayment) {
          const pickupRes = await triggerScheduledContractInvoice({
            offerId: existingOrder.builderOffer,
            triggerType: "pickup",
            loadNumber: loadNum,
            orderId: existingOrder._id,
          });
          if (!pickupRes.success) {
            const err = new BadRequestError(
              pickupRes.message ||
                "Final pickup installment payment is required before completing this order.",
            );
            err.requiresPaymentModal = true;
            err.pendingInvoice = pickupRes.invoice || null;
            throw err;
          }
          existingOrder.awaitingPickupPayment = false;
          existingOrder.pickupPaymentSettledAt = new Date();
          await existingOrder.save();
        }
        await triggerScheduledContractInvoice({
          offerId: existingOrder.builderOffer,
          triggerType: "load",
          loadNumber: loadNum,
          orderId: existingOrder._id,
        }).catch(() => {});
        const BuilderOfferModel = (await import("../../models/BuilderOffer.js")).default;
        await BuilderOfferModel.findByIdAndUpdate(existingOrder.builderOffer, {
          $max: { loadsCompleted: loadNum },
        }).catch(() => {});
      }
      const updatedSession = await Order.findOneAndUpdate(
        { _id: applicationId, status: "accepted", to_id: userId },
        {
          status: status,
        },
        { new: true },
      )
        .populate("to_id")
        .populate("user");
      if (updatedSession == null) {
        throw new NotFoundError("Order not found");
      }
      const dustbin = await Dustbin.findById(updatedSession.dustbin);
      if (!dustbin) {
        throw new NotFoundError("Dustbin not found");
      }

      // Find and remove the booking
      dustbin.bookings = dustbin.bookings.filter((booking) => {
        return !(
          new Date(booking.startDate).getTime() ===
          new Date(updatedSession.start_date).getTime() &&
          new Date(booking.endDate).getTime() ===
          new Date(updatedSession.end_date).getTime()
        );
      });

      await dustbin.save();
      const link = `https://api.binsapp.ai/customer-orders?orderId=${updatedSession._id}`;

      await sendNotification({
        user: userId,
        to_id: updatedSession.user._id,
        description:
          `Your Offer has been completed by ` + updatedSession?.to_id?.name,
        type: "order",
        title: "Offer completed",
        fcmtoken: updatedSession.user.fcmtoken,
        order: applicationId,
        noti: false,
        email: updatedSession.user?.email || "",
        html: offerAcceptedTemplate(link),
        customEmailTemplate: true,
      });

      // Log Operator Activity and Recalculate Score
      try {
        const effectiveEnd =
          updatedSession.new_end_date || updatedSession.end_date;
        const completedOnTime = isDeliveredOnTime(effectiveEnd);
        await JobEvent.create({
          operatorId: updatedSession.to_id._id,
          orderId: updatedSession._id,
          eventType: "JOB_COMPLETED",
          revenueGenerated: updatedSession.price || 0,
          onTime: completedOnTime,
        });
        await ScoreEngine.calculateOperatorScore(updatedSession.to_id._id);
        recomputeOperatorGrowth(updatedSession.to_id._id, {
          notify: true,
          reason: "order_completed",
        }).catch((growthErr) =>
          logger.error("Failed to recompute growth profile", growthErr),
        );
      } catch (scoreErr) {
        logger.error("Failed to update operator score", scoreErr);
      }

      return formatOrderPayload(updatedSession, PRICING_ROLES.OWNER);
    } catch (error) {
      throw error;
    }
  }
  async renteeOrder(
    query,
    page = 1,
    limit = 10,
    role = PRICING_ROLES.CUSTOMER,
  ) {
    try {
      const safePage = Math.max(1, parseInt(page) || 1);
      const safeLimit = Math.max(1, parseInt(limit) || 10);

      const basePopulate = [
        {
          path: "user",
          select: "name comp_name email phone profilePicture address location",
        },
        {
          path: "to_id",
          select:
            "name comp_name email phone profilePicture rating total_reviews location address stripe_connect_id",
        },
        {
          path: "dumbster",
          select: "name size price tons overagePerTon weight image",
        },
        {
          path: "dustbin",
          select: "name size price tons overagePerTon weight image",
        },
        "rentee_rating",
        "renter_rating",
        {
          path: "portaPotty",
          select: "name price",
        },
        {
          path: "treeRemoval",
          select: "title price",
        },
        {
          path: "junkRemoval",
          select: "title price",
        },
        {
          path: "company",
          select: "name comp_name email phone address",
        },
        "jobSite",
        {
          path: "leadId",
          select:
            "leadNumber status customerInfo estimate placementNotes serviceType dumpsterSize startDate numDays drivewayProtection createdAt",
        },
        {
          path: "assignOrder",
          populate: {
            path: "subUserDetail",
            select: "name phone profilePicture email",
          },
        },
      ];

      basePopulate.push(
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
      );

      const [orders, total] = await Promise.all([
        Order.find(query)
          .populate(basePopulate)
          .sort({ _id: -1 })
          .skip((safePage - 1) * safeLimit)
          .limit(safeLimit)
          .lean(),
        Order.countDocuments(query),
      ]);

      return {
        orders: applyRolePricingToList(orders || [], role),
        total,
        page: safePage,
        limit: safeLimit,
        totalPages: Math.ceil(total / safeLimit),
      };
    } catch (error) {
      throw error;
    }
  }
  async updateOnItsWay(senderId, orderId) {
    const updatedSession = await Order.findOne({
      _id: orderId,
      status: "accepted",
      to_id: senderId,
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
    const link = `https://binsapp.ai/rentee/orders?orderId=${updatedSession._id}`;
    await sendNotification({
      user: senderId,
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
      order: formatOrderPayload(updatedSession, PRICING_ROLES.CUSTOMER),
      title: onwayCopy.customer.title,
      message: onwayCopy.customer.description,
    });

    // Automated Multi-Channel Dispatch Alert (SMS + Push + In-App)
    try {
      await sendDispatchAlertToCustomer({
        order: updatedSession,
        alertType: "driver_on_way",
        actionLink: `https://binsapp.ai/orders/track?orderId=${updatedSession._id}`,
        senderId,
      });
    } catch (alertErr) {
      logger.warn("Automated dispatch alert error in updateOnItsWay:", alertErr);
    }

    return formatOrderPayload(updatedSession, PRICING_ROLES.OWNER);
  }
  async deleteUserOrder(Id, userId) {
    try {
      const order = await Order.findOne({ _id: Id, user: userId }).populate(
        "user",
      );
      if (!order) {
        throw new NotFoundError("Order not found");
      }

      // Only a still-searching (pending, unmatched) request may be cancelled.
      if (order.status !== "pending" || order.to_id != null) {
        throw new BadRequestError(
          "Request can no longer be cancelled because it has been accepted.",
        );
      }

      // Reverse the customer's payment.
      let paymentStatus = "none";
      if (order.payment_type === "wallet") {
        // Wallet funds are only debited when an owner accepts, so a pending
        // request has nothing to credit back.
        paymentStatus = "wallet_no_charge";
      } else if (order.paymentId) {
        const reversal = await refundPayment(
          order.paymentId,
          Number(order.price) || 0,
        );
        if (reversal.released) {
          paymentStatus = "hold_released";
        } else if (["succeeded", "pending"].includes(reversal.status)) {
          paymentStatus = "refunded";
        } else {
          paymentStatus = "reversal_failed";
          logger.error("Customer cancel payment reversal failed", {
            orderId: order._id?.toString(),
            reason: reversal.failure_reason,
          });
        }
      }

      // Mark cancelled (keep the record for history/audit) rather than deleting.
      const cancelled = await Order.findByIdAndUpdate(
        Id,
        {
          $set: {
            status: "cancelled",
            refunded:
              paymentStatus === "refunded" || paymentStatus === "hold_released",
            "metadata.searchExpired": false,
            "metadata.cancelledBy": "customer",
            "metadata.paymentHoldStatus": "cancelled",
            "metadata.paymentReversal": paymentStatus,
            "metadata.cancelledAt": new Date(),
          },
        },
        { new: true },
      );

      // Reverse the booking-time hold debit so the customer's ledger nets to
      // zero (the hold was released / refunded, so no money was actually taken).
      if (order.paymentId && paymentStatus !== "reversal_failed") {
        const bookingDebit = await TransactionModel.findOne({
          order: Id,
          stripePaymentIntentId: order.paymentId,
          type: "debit",
        });
        if (bookingDebit) {
          const alreadyReversed = await TransactionModel.findOne({
            order: Id,
            stripePaymentIntentId: order.paymentId,
            type: "credit",
            "metadata.flow": "booking_cancel_reversal",
          });
          if (!alreadyReversed) {
            await TransactionModel.create({
              user: bookingDebit.user,
              order: Id,
              amount: bookingDebit.amount,
              type: "credit",
              stripePaymentIntentId: order.paymentId,
              metadata: {
                source: "http",
                flow: "booking_cancel_reversal",
                reason: "Hold released — booking authorization reversed",
              },
            });
          }
        }
      }

      // Stop pending dispatch waves and the auto-expiry job.
      await DispatchService.cancelRemainingWaves(Id).catch((err) =>
        logger.error("cancelRemainingWaves failed on customer cancel", err),
      );
      await cancelOrderExpiry(Id).catch((err) =>
        logger.error("cancelOrderExpiry failed on customer cancel", err),
      );

      const cancelCopy = orderMessages.preMatchCancelled({
        customerName: order.user?.name,
        serviceType: order.service_type,
        order,
      });

      await OrderTimeline.create({
        order: Id,
        orderDeatil: cancelled,
        ...timelineEntry(cancelCopy),
      });

      // Remove it from every notified owner's live request feed.
      if (order.userIds?.length) {
        for (const ownerId of order.userIds) {
          io.to(`user_${ownerId.toString()}`).emit("cancel-order-renter", {
            success: true,
            order: formatOrderPayload(cancelled, PRICING_ROLES.OWNER),
            orderId: Id,
            title: cancelCopy.operator.title,
            message: cancelCopy.operator.description,
          });
        }
      }

      const notifyPromises = [];

      // Notify admin.
      const adminUser = await User.findOne({
        $or: [{ type: "admin" }, { role: "admin" }],
      })
        .select("_id fcmtoken")
        .lean();
      if (adminUser) {
        io.to(`user_${adminUser._id.toString()}`).emit("admin-noti", {
          success: true,
          title: cancelCopy.admin.title,
          message: cancelCopy.admin.description,
          type: "order",
        });
        notifyPromises.push(
          sendNotification({
            user: userId.toString(),
            to_id: adminUser._id.toString(),
            description: cancelCopy.admin.description,
            type: "order",
            title: cancelCopy.admin.title,
            fcmtoken: adminUser?.fcmtoken || "",
            order: Id,
            email: "",
          }),
        );
      }

      // Confirm to the customer.
      io.to(`user_${userId.toString()}`).emit("cancel-order-rentee", {
        success: true,
        order: formatOrderPayload(cancelled, PRICING_ROLES.CUSTOMER),
        title: cancelCopy.customer.title,
        message: cancelCopy.customer.description,
      });

      Promise.all(notifyPromises).catch((err) =>
        logger.error("Customer cancel notification failed", err),
      );

      return {
        order: formatOrderPayload(cancelled, PRICING_ROLES.CUSTOMER),
        paymentStatus,
      };
    } catch (error) {
      throw error;
    }
  }
  async checkRate(userId) {
    try {
      const findOrder = await Order.findOne({
        user: userId,
        renteeRate: false,
        status: "completed",
      })
        .populate("to_id")
        .populate("user")
        .populate("dumbster")
        .populate("dustbin")
        .lean();
      if (!findOrder) {
        return null;
      }
      await Order.findByIdAndUpdate(
        findOrder._id,
        { renteeRate: true },
        { new: true },
      );
      return formatOrderPayload(findOrder, PRICING_ROLES.CUSTOMER);
    } catch (error) {
      throw error;
    }
  }
  async renterCheckRate(userId) {
    try {
      const findOrder = await Order.findOne({
        to_id: userId,
        renterRate: false,
        status: "completed",
      })
        .populate("to_id")
        .populate("user")
        .populate("dumbster")
        .populate("dustbin")
        .populate("portaPotty")
        .lean();
      if (!findOrder) {
        return null;
      }
      await Order.findByIdAndUpdate(
        findOrder._id,
        { renterRate: true },
        { new: true },
      );
      return formatOrderPayload(findOrder, PRICING_ROLES.OWNER);
    } catch (error) {
      throw error;
    }
  }
  async adminCancelRequestUpdate(orderId, status, adminId) {
    try {
      const findOrder = await Order.findById(orderId).populate(
        "to_id user dumbster dustbin portaPotty",
      );

      if (!findOrder) {
        throw new NotFoundError("Order not found");
      }

      if (status == "accepted") {
        // Protection add-ons are non-refundable (kept by admin); refund the base.
        const privacyAmount = getAddonFees({
          driveaway: findOrder.driveaway,
          cancelation: findOrder.cancelation,
        });
        const amount = Number(findOrder.price) - privacyAmount; // base refunded
        const isWallet = findOrder.payment_type === "wallet";
        const customerId = findOrder.user._id.toString();
        const ownerId =
          findOrder.to_id?._id?.toString() || findOrder.to_id?.toString();

        let refundOk = false;

        if (isWallet) {
          // Wallet: refund the base to the customer and claw back the owner
          // payout + admin commission that were credited at accept-time. Add-ons
          // stay with the admin (non-refundable). Ledger nets to: customer
          // −addons, owner 0, admin +addons.
          const ownerPayout = Number(
            computeSplit(Number(findOrder.price), {
              driveaway: findOrder.driveaway,
              cancelation: findOrder.cancelation,
            }).amount,
          );
          const commission = Number((amount - ownerPayout).toFixed(2));

          const adminForFee = await User.findOne({
            $or: [{ type: "admin" }, { role: "admin" }],
          })
            .select("_id")
            .lean();

          const walletOps = [
            User.findByIdAndUpdate(customerId, { $inc: { balance: amount } }),
          ];
          if (ownerId && ownerPayout > 0) {
            walletOps.push(
              User.findByIdAndUpdate(ownerId, {
                $inc: { balance: -ownerPayout },
              }),
            );
          }
          if (adminForFee && commission > 0) {
            walletOps.push(
              User.findByIdAndUpdate(adminForFee._id, {
                $inc: { balance: -commission },
              }),
            );
          }
          await Promise.all(walletOps);

          const clawbackTxns = [
            TransactionModel.create({
              user: customerId,
              order: orderId,
              amount,
              type: "credit",
              stripePaymentIntentId: null,
              metadata: {
                source: "http",
                flow: "admin_cancel_refund",
                payment_type: "wallet",
                reason: "Base refunded to customer on admin cancellation",
              },
            }),
          ];
          if (ownerId && ownerPayout > 0) {
            clawbackTxns.push(
              TransactionModel.create({
                user: ownerId,
                order: orderId,
                amount: ownerPayout,
                type: "debit",
                stripePaymentIntentId: null,
                metadata: {
                  source: "http",
                  flow: "admin_cancel_clawback",
                  payment_type: "wallet",
                  reason: "Owner payout reversed on admin cancellation",
                },
              }),
            );
          }
          if (adminForFee && commission > 0) {
            clawbackTxns.push(
              TransactionModel.create({
                user: adminForFee._id,
                order: orderId,
                amount: commission,
                type: "debit",
                stripePaymentIntentId: null,
                metadata: {
                  source: "http",
                  flow: "admin_cancel_clawback",
                  payment_type: "wallet",
                  reason: "Platform commission reversed on admin cancellation",
                },
              }),
            );
          }
          await Promise.all(clawbackTxns);
          refundOk = true;
        } else {
          // Card: refund the base via Stripe. The owner was not paid yet
          // (transfer only happens at completion), so no clawback is needed.
          const refund = await refundPayment(findOrder.paymentId, amount);
          refundOk = ["succeeded", "pending"].includes(refund.status);

          if (refundOk) {
            await TransactionModel.create({
              user: customerId,
              order: orderId,
              amount,
              type: "credit",
              stripePaymentIntentId: findOrder.paymentId,
              metadata: {
                source: "http",
                flow: "admin_cancel_refund",
                reason: "Base refunded to customer on admin cancellation",
              },
            });
          } else {
            logger.error("Admin cancel refund failed", {
              orderId: findOrder._id?.toString(),
              reason: refund.failure_reason,
            });
          }
        }

        findOrder.cancelation_request = false;
        findOrder.status = "cancelled";
        findOrder.refunded = refundOk;
        await findOrder.save();

        const cancelApprovedCopy = orderMessages.cancellationApproved({
          customerName: findOrder.user?.name,
          providerName: findOrder.to_id?.name,
          serviceType: findOrder.service_type,
          order: findOrder,
          refunded: findOrder.refunded,
        });

        // Customer-facing: their order was cancelled by the provider.
        await sendNotification({
          user: findOrder.to_id._id.toString(),
          to_id: findOrder.user._id.toString(),
          description: cancelApprovedCopy.customer.description,
          type: "order",
          title: cancelApprovedCopy.customer.title,
          fcmtoken: findOrder.user.fcmtoken,
          order: orderId,
          noti: false,
          email: findOrder.user?.email || "",
        });

        // Owner-facing: their cancellation request was approved.
        await sendNotification({
          user: adminId,
          to_id: findOrder.to_id._id.toString(),
          description: cancelApprovedCopy.operator.description,
          type: "order",
          title: cancelApprovedCopy.operator.title,
          fcmtoken: findOrder.to_id.fcmtoken,
          order: orderId,
          noti: false,
          email: findOrder.to_id?.email || "",
        });

        // Log Operator Cancellation Activity and Recalculate Score
        try {
          await JobEvent.create({
            operatorId: findOrder.to_id._id,
            orderId: findOrder._id,
            eventType: "JOB_CANCELLED",
            revenueGenerated: 0,
          });
          await ScoreEngine.calculateOperatorScore(findOrder.to_id._id);
          if (refundOk) {
            applyGrowthPenalty(findOrder.to_id._id, {
              type: "refund",
              orderId: findOrder._id,
              note: "Admin cancellation refund",
              source: "admin_cancel",
            }).catch((err) =>
              logger.error("Growth refund penalty failed", err),
            );
          } else {
            recomputeOperatorGrowth(findOrder.to_id._id, {
              notify: true,
              reason: "order_cancelled",
            }).catch((err) =>
              logger.error("Growth recompute on cancel failed", err),
            );
          }
        } catch (scoreErr) {
          logger.error(
            "Failed to update operator score on cancellation",
            scoreErr,
          );
        }

        io.to(`user_${findOrder.user._id.toString()}`).emit(
          "cancel-order-rentee",
          {
            success: true,
            order: findOrder,
            title: cancelApprovedCopy.customer.title,
            message: cancelApprovedCopy.customer.description,
          },
        );
        io.to(`user_${findOrder.to_id._id.toString()}`).emit(
          "cancel-order-status",
          {
            success: true,
            order: findOrder,
            title: cancelApprovedCopy.operator.title,
            message: cancelApprovedCopy.operator.description,
          },
        );
      } else {
        const cancelRejectedCopy = orderMessages.cancellationRejected({
          serviceType: findOrder.service_type,
          order: findOrder,
        });
        await sendNotification({
          user: adminId,
          to_id: findOrder.to_id._id.toString(),
          description: cancelRejectedCopy.operator.description,
          type: "order",
          title: cancelRejectedCopy.operator.title,
          fcmtoken: findOrder.to_id.fcmtoken,
          order: orderId,
          noti: false,
          email: findOrder.to_id?.email || "",
        });
        findOrder.cancelation_request = false;
        await findOrder.save();
        io.to(`user_${findOrder.to_id._id.toString()}`).emit(
          "cancel-order-status",
          {
            success: true,
            order: findOrder,
            title: cancelRejectedCopy.operator.title,
            message: cancelRejectedCopy.operator.description,
          },
        );
      }
      return {
        findOrder,
      };
    } catch (error) {
      logger.error("adminCancelRequestUpdate error", error);
      throw error;
    }
  }

  async adminRefunedRequestUpdate(orderId, adminId) {
    try {
      const findOrder = await Order.findById(orderId).populate(
        "to_id user dumbster dustbin portaPotty",
      );

      if (!findOrder) {
        throw new NotFoundError("Order not found");
      }

      findOrder.refunded = true;
      await findOrder.save();

      await sendNotification({
        user: adminId,
        to_id: findOrder.user._id.toString(),
        description: `Your Order payment has been refunded by admin!`,
        type: "order",
        title: "Order update",
        fcmtoken: findOrder.user.fcmtoken,
        order: orderId,
        noti: false,
        email: findOrder.user?.email || "",
      });
      io.to(findOrder.user._id.toString()).emit("cancel-order-payment", {
        success: true,
        order: findOrder,
        title: "Order Update",
        message: `Your Order payment has been refunded by admin!`,
      });
    } catch (error) {
      logger.error("adminRefunedRequestUpdate error", error);
      throw error;
    }
  }

  async adminTransferRequestUpdate(orderId, adminId) {
    try {
      const findOrder = await Order.findById(orderId).populate(
        "to_id user dumbster dustbin portaPotty",
      );

      if (!findOrder) {
        throw new NotFoundError("No order found.");
      }

      findOrder.transfer = true;
      await findOrder.save();

      await sendNotification({
        user: adminId,
        to_id: findOrder.to_id._id.toString(),
        description: `Your Order payment has been transfer to you by admin.`,
        type: "order",
        title: "Order update",
        fcmtoken: findOrder.to_id.fcmtoken,
        order: orderId,
        noti: false,
        email: findOrder.to_id?.email || "",
      });

      io.to(findOrder.to_id?._id?.toString()).emit("completed-order-payment", {
        success: true,
        order: findOrder,
        title: "Order Update",
        message: `Your Order payment has been transfer to you by admin.`,
      });
      return findOrder;
    } catch (error) {
      logger.error("adminTransferRequestUpdate error", error);
      throw error;
    }
  }
  /**
   * Returns the latest known driver/dumpster coordinates for an order so the map
   * can seed the marker if a socket `location-update` was missed. Prefers the
   * assigned sub-driver's location, then falls back to the order owner's live
   * coordinates. Only the order's customer or owner may read it.
   */
  async getOrderLiveLocation(orderId, requesterId) {
    const order = await Order.findById(orderId)
      .populate("to_id", "currentlat currentlng name")
      .populate({
        path: "assignOrder",
        populate: { path: "subUserDetail", select: "location name" },
      })
      .lean();
    if (!order) throw new NotFoundError("Order not found");

    const requester = requesterId?.toString();
    const isCustomer = order.user?.toString() === requester;
    const isOwner = order.to_id?._id?.toString() === requester;
    if (!isCustomer && !isOwner) {
      throw new ForbiddenError("You are not allowed to track this order.");
    }

    let currentlat = null;
    let currentlng = null;
    let driverId = null;
    let driverName = null;

    const subDriver = order.assignOrder?.subUserDetail;
    const subCoords = subDriver?.location?.coordinates;
    // [0, 0] is the schema default ("never sent"), not a real position.
    const subHasFix =
      Array.isArray(subCoords) &&
      subCoords.length === 2 &&
      !(Number(subCoords[0]) === 0 && Number(subCoords[1]) === 0);
    if (subHasFix) {
      currentlng = subCoords[0];
      currentlat = subCoords[1];
      driverId = subDriver._id;
      driverName = subDriver.name || null;
    } else if (order.to_id) {
      currentlat = order.to_id.currentlat ?? null;
      currentlng = order.to_id.currentlng ?? null;
      driverId = order.to_id._id;
      driverName = order.to_id.name || null;
    }

    return {
      orderId: order._id,
      userId: driverId,
      driverName,
      currentlat,
      currentlng,
      onway: order.onway === true,
      status: order.status,
      hasLocation: currentlat != null && currentlng != null,
    };
  }

  async getOrderTimeline(orderId, role = "admin") {
    try {
      const entries = await OrderTimeline.find({
        order: orderId,
      })
        .sort({ createdAt: 1 })
        .lean();
      const withMessages = entries.map((entry) => {
        let message = entry.message;
        if (role === "customer" && entry.customerMessage) {
          message = entry.customerMessage;
        } else if (role === "operator" && entry.operatorMessage) {
          message = entry.operatorMessage;
        } else if (role === "admin" && entry.adminMessage) {
          message = entry.adminMessage;
        }
        return { ...entry, message };
      });
      return formatTimelineEntries(withMessages, role);
    } catch (error) {
      logger.error("getOrderTimeline error", error);
      throw error;
    }
  }

  async getSingleOrder(orderId, userId, role = PRICING_ROLES.CUSTOMER) {
    if (!orderId) throw new BadRequestError("Order ID is required");

    const order = await Order.findById(orderId)
      .populate([
        "user",
        "dumbster",
        "portaPotty",
        "treeRemoval",
        "junkRemoval",
        "company",
        "jobSite",
        "to_id",
        {
          path: "userIds",
          select:
            "name comp_name email phone profilePicture rating total_reviews location address",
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
      ])
      .lean();

    if (!order) {
      throw new NotFoundError("Order not found");
    }

    const requester = userId ? userId.toString() : null;
    const isCustomer =
      order.user?._id?.toString() === requester ||
      order.user?.toString() === requester;
    const isOwner =
      order.to_id?._id?.toString() === requester ||
      order.to_id?.toString() === requester;
    const isDriver =
      order.assignOrder?.subUserDetail?._id?.toString() === requester;

    if (requester && !isCustomer && !isOwner && !isDriver) {
      const userDoc = await User.findById(userId).select("type role").lean();
      const isAdmin = userDoc?.type === "admin" || userDoc?.role === "admin";
      if (!isAdmin) {
        throw new ForbiddenError("You are not authorized to view this order");
      }
    }

    return formatOrderPayload(order, role);
  }
  async deleteAdminOrder(Id, deletedBy = null) {
    try {
      // Soft delete — the order stays in the system (admin Orders → Deleted tab) but is
      // hidden from customers, providers, stats and every default query.
      const deletedSession = await Order.findOneAndUpdate(
        { _id: Id, isDeleted: { $ne: true } },
        { $set: { isDeleted: true, deletedAt: new Date(), deletedBy } },
        { new: true },
      );
      if (deletedSession == null) {
        throw new NotFoundError("Order not found");
      }
      return deletedSession;
    } catch (error) {
      throw error;
    }
  }
  async getAdminManualReviewRequest(query, { page, limit }) {
    try {
      const [adminManualReviewRequests, total] = await Promise.all([
        AdminManualReviewRequest.find(query)
          .populate("userId")
          .sort({ createdAt: -1 })
          .skip((page - 1) * limit)
          .limit(limit)
          .lean(),
        AdminManualReviewRequest.countDocuments(query),
      ]);
      const totalPages = Math.ceil(total / limit);
      const currentPage = parseInt(page);
      return {
        adminManualReviewRequests,
        total,
        totalPages,
        currentPage,
        page,
        limit,
      };
    } catch (error) {
      logger.error("getAdminManualReviewRequest error", error);
      throw error;
    }
  }
  async udpateAdminManualReviewRequest(id, data) {
    try {
      const adminManualReviewRequest =
        await AdminManualReviewRequest.findByIdAndUpdate(id, data, {
          new: true,
        });
      if (!adminManualReviewRequest) {
        throw new NotFoundError("Manual review request not found");
      }
      return adminManualReviewRequest;
    } catch (error) {
      logger.error("udpateAdminManualReviewRequest error", error);
      throw error;
    }
  }

  async getRenterCalendarOrders({
    userId,
    startDate,
    endDate,
    service_type,
    status,
    driverId,
  }) {
    try {
      const query = { to_id: userId };
      const now = new Date();
      const rangeStart = startDate
        ? new Date(startDate)
        : new Date(now.getFullYear(), now.getMonth(), 1);
      const rangeEnd = endDate
        ? new Date(endDate)
        : new Date(rangeStart.getTime() + 60 * 24 * 60 * 60 * 1000);
      rangeEnd.setHours(23, 59, 59, 999);

      // Status filtering:
      if (status && status !== "all") {
        query.status = status;
      } else {
        query.status = { $in: ["accepted", "completed", "pending"] };
      }

      // Service type filtering:
      if (service_type && service_type !== "all") {
        if (
          service_type.toLowerCase() === "dumpster" ||
          service_type.toLowerCase() === "dumbster"
        ) {
          query.service_type = { $in: ["Dumbster", "Dumpster"] };
        } else {
          query.service_type = new RegExp(`^${service_type}$`, "i");
        }
      }

      // Date range filtering:
      if (startDate || endDate) {
        const start = startDate ? new Date(startDate) : new Date(0);
        const end = endDate ? new Date(endDate) : new Date("2100-01-01");
        end.setHours(23, 59, 59, 999);

        query.$and = [
          {
            $or: [
              { start_date: { $lte: end } },
              { createdAt: { $lte: end } },
            ],
          },
          {
            $or: [
              { end_date: { $gte: start } },
              {
                $and: [
                  { $or: [{ end_date: null }, { end_date: { $exists: false } }] },
                  { $or: [{ start_date: { $gte: start } }, { createdAt: { $gte: start } }] },
                ],
              },
            ],
          },
        ];
      }

      const orders = await Order.find(query)
        .populate([
          { path: "user", select: "name email phone avatar" },
          "dumbster",
          "dustbin",
          "to_id",
          "portaPotty",
          "treeRemoval",
          "junkRemoval",
          "company",
          {
            path: "builderOffer",
            select:
              "title exchangeMode exchangeEveryDays estimatedLoads loadsCompleted rotationsPaused maxOnsiteAtOnce billingMode",
          },
          {
            path: "assignOrder",
            populate: {
              path: "subUserDetail",
              select: "name phone avatar status",
            },
          },
        ])
        .sort({ start_date: 1, createdAt: 1 })
        .lean();

      let filteredOrders = orders;
      if (driverId && driverId !== "all") {
        filteredOrders = orders.filter((o) => {
          const subId =
            o.assignOrder?.subUserDetail?._id?.toString() ||
            o.assignOrder?.subUserDetail?.toString();
          return subId === driverId.toString();
        });
      }

      const pricedOrders = applyRolePricingToList(
        filteredOrders || [],
        PRICING_ROLES.OWNER,
      );

      const recurringOrders =
        (!status || status === "all" || status === "accepted") &&
        (!service_type ||
          service_type === "all" ||
          ["dumpster", "dumbster"].includes(service_type.toLowerCase()))
          ? await Order.find({
              to_id: userId,
              status: "accepted",
              company: { $ne: null },
              service_type: { $in: ["Dumbster", "Dumpster"] },
              "metadata.exchangeMode": "automatic",
              "metadata.nextExchangeAt": {
                $lte: rangeEnd,
              },
            })
              .populate([
                { path: "user", select: "name comp_name email phone avatar profilePicture" },
                { path: "to_id", select: "name comp_name" },
                { path: "company", select: "companyName" },
                { path: "jobSite", select: "siteName" },
                "dumbster",
                {
                  path: "builderOffer",
                  select: "title exchangeMode exchangeEveryDays estimatedLoads rotationsPaused",
                },
                {
                  path: "assignOrder",
                  populate: {
                    path: "subUserDetail",
                    select: "name phone avatar status",
                  },
                },
              ])
              .lean()
          : [];
      const recurringOrdersForDriver =
        driverId && driverId !== "all"
          ? recurringOrders.filter((order) => {
              const assignedDriverId =
                order.assignOrder?.subUserDetail?._id?.toString() ||
                order.assignOrder?.subUserDetail?.toString();
              return assignedDriverId === driverId.toString();
            })
          : recurringOrders;

      const calendarEvents = pricedOrders.map((order) => {
        const sDate = order.start_date || order.createdAt;
        const eDate = order.end_date || sDate;

        const startObj = new Date(sDate);
        const endObj = new Date(eDate);
        const diffTime = Math.abs(endObj - startObj);
        const calculatedDays = Math.max(
          1,
          Math.ceil(diffTime / (1000 * 60 * 60 * 24)),
        );
        const numDays = order.num_days || calculatedDays;

        const isMultiDay =
          order.service_type === "Dumbster" ||
          order.service_type === "Dumpster" ||
          order.service_type === "Porta Potty" ||
          endObj.toDateString() !== startObj.toDateString();

        const isOverdue = order.status === "accepted" && endObj < now;

        let daysRemaining = 0;
        if (order.status === "accepted") {
          const diffRemaining = endObj - now;
          daysRemaining = Math.ceil(diffRemaining / (1000 * 60 * 60 * 24));
        }

        let serviceType = order.service_type;
        if (serviceType === "Dumbster") serviceType = "Dumpster";

        let assetTitle = serviceType;
        if (serviceType === "Dumpster") {
          assetTitle = order.dumbster?.size
            ? `${order.dumbster.size} Yard Dumpster`
            : "Dumpster Rental";
          if (order.dustbin?.bin_number || order.dustbin?.dustbin_number) {
            assetTitle += ` (#${order.dustbin.bin_number || order.dustbin.dustbin_number})`;
          }
        } else if (serviceType === "Porta Potty") {
          assetTitle = order.portaPotty?.type
            ? `${order.portaPotty.type} Porta Potty`
            : "Porta Potty Rental";
        } else if (serviceType === "Junk Removal") {
          assetTitle = order.junkRemoval?.name || "Junk Removal Job";
        } else if (serviceType === "Tree Removal") {
          assetTitle = order.treeRemoval?.name || "Tree Removal Job";
        }

        return {
          id: order._id,
          orderId: order._id,
          title: `${assetTitle} — ${order.user?.name || "Customer"}`,
          assetTitle,
          service_type: serviceType,
          status: order.status,
          startDate: sDate,
          endDate: eDate,
          validDate: eDate,
          numDays,
          isMultiDay,
          isOverdue,
          daysRemaining,
          readyToPickup: Boolean(order.readyToPickup),
          amount: order.amount || order.price || 0,
          price: order.price || order.amount || 0,
          address: order.address || "",
          location: order.location,
          placement: {
            location: order.placementLocation || "",
            note: order.placementNote || "",
            gateCode: order.gateAccessCode || "",
            surface: order.drivewaySurfaceType || "",
            accessInstructions: order.accessInstructions || "",
            placementPhotos: order.placementPhotos || [],
          },
          customer: {
            id: order.user?._id,
            name: order.user?.name || "Customer",
            phone: order.user?.phone || "",
            email: order.user?.email || "",
            avatar: order.user?.avatar || "",
          },
          company: {
            id: order.company?._id || order.company || null,
            name: order.company?.companyName || "",
          },
          driver: order.assignOrder?.subUserDetail
            ? {
              id: order.assignOrder.subUserDetail._id,
              name: order.assignOrder.subUserDetail.name,
              phone: order.assignOrder.subUserDetail.phone,
              avatar: order.assignOrder.subUserDetail.avatar,
              status: order.assignOrder.status,
              assignmentType: order.assignOrder.assignmentType,
            }
            : null,
          assignOrderId: order.assignOrder?._id || null,
          details: {
            dumpster: order.dumbster,
            portaPotty: order.portaPotty,
            junkRemoval: order.junkRemoval,
            treeRemoval: order.treeRemoval,
            dustbin: order.dustbin,
            category: order.category,
            subCategory: order.subCategory,
          },
          builderOffer: order.builderOffer
            ? {
                id: order.builderOffer._id,
                title: order.builderOffer.title,
                exchangeMode: order.builderOffer.exchangeMode,
                exchangeEveryDays: order.builderOffer.exchangeEveryDays,
                estimatedLoads: order.builderOffer.estimatedLoads,
                loadsCompleted: order.builderOffer.loadsCompleted,
                rotationsPaused: Boolean(order.builderOffer.rotationsPaused),
                maxOnsiteAtOnce: order.builderOffer.maxOnsiteAtOnce,
                billingMode: order.builderOffer.billingMode,
              }
            : null,
          loadSequenceNumber: order.loadSequenceNumber || 1,
          createdAt: order.createdAt,
          rawOrder: order,
        };
      });

      const projectedRotationEvents = await projectRecurringRotations(
        recurringOrdersForDriver,
        rangeStart,
        rangeEnd,
        now,
      );

      const allEvents = [...calendarEvents, ...projectedRotationEvents];

      const totalOrders = calendarEvents.length;
      const activeRentals = calendarEvents.filter(
        (e) => e.status === "accepted",
      ).length;
      const completedCount = calendarEvents.filter(
        (e) => e.status === "completed",
      ).length;
      const overdueCount = calendarEvents.filter((e) => e.isOverdue).length;

      const todayStr = now.toISOString().split("T")[0];
      const dropoffsToday = calendarEvents.filter((e) => {
        const s = new Date(e.startDate).toISOString().split("T")[0];
        return s === todayStr;
      }).length;

      const pickupsToday = calendarEvents.filter((e) => {
        const en = new Date(e.endDate).toISOString().split("T")[0];
        return en === todayStr && e.status === "accepted";
      }).length;

      const totalRevenue = calendarEvents.reduce(
        (acc, item) => acc + (Number(item.amount) || Number(item.price) || 0),
        0,
      );

      return {
        events: allEvents,
        summary: {
          totalOrders,
          activeRentals,
          completedCount,
          overdueCount,
          dropoffsToday,
          pickupsToday,
          totalRevenue,
          projectedRotations: projectedRotationEvents.length,
        },
      };
    } catch (error) {
      logger.error("getRenterCalendarOrders error", error);
      throw error;
    }
  }

  async getAdminCalendarOrders({
    startDate,
    endDate,
    service_type,
    status,
    providerId,
    customerId,
    driverId,
  }) {
    try {
      const query = {};

      if (providerId && providerId !== "all") {
        query.to_id = providerId;
      }
      if (customerId && customerId !== "all") {
        query.user = customerId;
      }

      if (status && status !== "all") {
        query.status = status;
      }

      if (service_type && service_type !== "all") {
        if (
          service_type.toLowerCase() === "dumpster" ||
          service_type.toLowerCase() === "dumbster"
        ) {
          query.service_type = { $in: ["Dumbster", "Dumpster"] };
        } else {
          query.service_type = new RegExp("^" + service_type + "$", "i");
        }
      }

      if (startDate || endDate) {
        const start = startDate ? new Date(startDate) : new Date(0);
        const end = endDate ? new Date(endDate) : new Date("2100-01-01");
        end.setHours(23, 59, 59, 999);

        query.$or = [
          {
            start_date: { $lte: end },
            $or: [
              { end_date: { $gte: start } },
              { end_date: null },
              { end_date: { $exists: false } },
            ],
          },
          {
            createdAt: { $gte: start, $lte: end },
          },
        ];
      }

      const orders = await Order.find(query)
        .populate([
          { path: "user", select: "name email phone avatar profilePicture cus_id" },
          { path: "to_id", select: "name comp_name email phone avatar profilePicture" },
          "dumbster",
          "dustbin",
          "portaPotty",
          "treeRemoval",
          "junkRemoval",
          "company",
          {
            path: "assignOrder",
            populate: {
              path: "subUserDetail",
              select: "name phone avatar profilePicture status",
            },
          },
        ])
        .sort({ start_date: 1, createdAt: 1 })
        .lean();

      let filteredOrders = orders;
      if (driverId && driverId !== "all") {
        filteredOrders = orders.filter((o) => {
          const subId =
            o.assignOrder?.subUserDetail?._id?.toString() ||
            o.assignOrder?.subUserDetail?.toString();
          return subId === driverId.toString();
        });
      }

      const pricedOrders = applyRolePricingToList(
        filteredOrders || [],
        PRICING_ROLES.ADMIN,
      );

      const now = new Date();
      const rangeStart = startDate
        ? new Date(startDate)
        : new Date(now.getFullYear(), now.getMonth() - 1, 1);
      const rangeEnd = endDate
        ? new Date(endDate)
        : new Date(now.getFullYear(), now.getMonth() + 2, 0);
      rangeEnd.setHours(23, 59, 59, 999);

      const recurringOrders =
        (!status || status === "all" || status === "accepted") &&
        (!service_type ||
          service_type === "all" ||
          ["dumpster", "dumbster"].includes(service_type.toLowerCase()))
          ? await Order.find({
              ...(providerId && providerId !== "all" ? { to_id: providerId } : {}),
              ...(customerId && customerId !== "all" ? { user: customerId } : {}),
              status: "accepted",
              company: { $ne: null },
              service_type: { $in: ["Dumbster", "Dumpster"] },
              "metadata.exchangeMode": "automatic",
              "metadata.nextExchangeAt": {
                $lte: rangeEnd,
              },
            })
              .populate([
                { path: "user", select: "name comp_name email phone avatar profilePicture" },
                { path: "to_id", select: "name comp_name email phone avatar profilePicture" },
                { path: "company", select: "companyName" },
                { path: "jobSite", select: "siteName" },
                "dumbster",
                {
                  path: "builderOffer",
                  select: "title exchangeMode exchangeEveryDays estimatedLoads rotationsPaused",
                },
                {
                  path: "assignOrder",
                  populate: {
                    path: "subUserDetail",
                    select: "name phone avatar profilePicture status",
                  },
                },
              ])
              .lean()
          : [];
      const recurringOrdersForDriver =
        driverId && driverId !== "all"
          ? recurringOrders.filter((order) => {
              const assignedDriverId =
                order.assignOrder?.subUserDetail?._id?.toString() ||
                order.assignOrder?.subUserDetail?.toString();
              return assignedDriverId === driverId.toString();
            })
          : recurringOrders;

      const calendarEvents = pricedOrders.map((order) => {
        const sDate = order.start_date || order.createdAt;
        const eDate = order.end_date || sDate;

        const startObj = new Date(sDate);
        const endObj = new Date(eDate);
        const diffTime = Math.abs(endObj - startObj);
        const calculatedDays = Math.max(
          1,
          Math.ceil(diffTime / (1000 * 60 * 60 * 24)),
        );
        const numDays = order.num_days || calculatedDays;

        const isMultiDay =
          order.service_type === "Dumbster" ||
          order.service_type === "Dumpster" ||
          order.service_type === "Porta Potty" ||
          endObj.toDateString() !== startObj.toDateString();

        const isOverdue = order.status === "accepted" && endObj < now;

        let daysRemaining = 0;
        if (order.status === "accepted") {
          const diffRemaining = endObj - now;
          daysRemaining = Math.ceil(diffRemaining / (1000 * 60 * 60 * 24));
        }

        let serviceType = order.service_type;
        if (serviceType === "Dumbster") serviceType = "Dumpster";

        let assetTitle = serviceType;
        if (serviceType === "Dumpster") {
          assetTitle = order.dumbster?.size
            ? `${order.dumbster.size} Yard Dumpster`
            : "Dumpster Rental";
          if (order.dustbin?.bin_number || order.dustbin?.dustbin_number) {
            assetTitle += ` (#${order.dustbin.bin_number || order.dustbin.dustbin_number})`;
          }
        } else if (serviceType === "Porta Potty") {
          assetTitle = order.portaPotty?.type
            ? `${order.portaPotty.type} Porta Potty`
            : "Porta Potty Rental";
        } else if (serviceType === "Junk Removal") {
          assetTitle = order.junkRemoval?.name || "Junk Removal Job";
        } else if (serviceType === "Tree Removal") {
          assetTitle = order.treeRemoval?.name || "Tree Removal Job";
        }

        return {
          id: order._id,
          orderId: order._id,
          order_no: order.order_no || order._id,
          title: `${assetTitle} — ${order.user?.name || "Customer"}`,
          assetTitle,
          service_type: serviceType,
          status: order.status,
          startDate: sDate,
          endDate: eDate,
          validDate: eDate,
          numDays,
          isMultiDay,
          isOverdue,
          daysRemaining,
          readyToPickup: Boolean(order.readyToPickup),
          amount: order.amount || order.price || 0,
          price: order.price || order.amount || 0,
          address: order.address || "",
          location: order.location,
          placement: {
            location: order.placementLocation || "",
            note: order.placementNote || "",
            gateCode: order.gateAccessCode || "",
            surface: order.drivewaySurfaceType || "",
            accessInstructions: order.accessInstructions || "",
            placementPhotos: order.placementPhotos || [],
          },
          customer: {
            id: order.user?._id,
            name: order.user?.name || "Customer",
            phone: order.user?.phone || "",
            email: order.user?.email || "",
            avatar: order.user?.avatar || "",
            profilePicture: order.user?.profilePicture || "",
          },
          company: {
            id: order.company?._id || order.company || null,
            name: order.company?.companyName || "",
          },
          provider: {
            id: order.to_id?._id,
            name: order.to_id?.comp_name || order.to_id?.name || "Provider",
            comp_name: order.to_id?.comp_name || "",
            phone: order.to_id?.phone || "",
            email: order.to_id?.email || "",
            avatar: order.to_id?.avatar || "",
            profilePicture: order.to_id?.profilePicture || "",
          },
          driver: order.assignOrder?.subUserDetail
            ? {
                id: order.assignOrder.subUserDetail._id,
                name: order.assignOrder.subUserDetail.name,
                phone: order.assignOrder.subUserDetail.phone,
                avatar: order.assignOrder.subUserDetail.avatar,
                profilePicture: order.assignOrder.subUserDetail.profilePicture,
                status: order.assignOrder.status,
                assignmentType: order.assignOrder.assignmentType,
              }
            : null,
          assignOrderId: order.assignOrder?._id || null,
          details: {
            dumpster: order.dumbster,
            portaPotty: order.portaPotty,
            junkRemoval: order.junkRemoval,
            treeRemoval: order.treeRemoval,
            dustbin: order.dustbin,
            category: order.category,
            subCategory: order.subCategory,
          },
          builderOffer: order.builderOffer
            ? {
                id: order.builderOffer._id,
                title: order.builderOffer.title,
                exchangeMode: order.builderOffer.exchangeMode,
                exchangeEveryDays: order.builderOffer.exchangeEveryDays,
                estimatedLoads: order.builderOffer.estimatedLoads,
                rotationsPaused: Boolean(order.builderOffer.rotationsPaused),
              }
            : null,
          createdAt: order.createdAt,
          rawOrder: order,
        };
      });

      const projectedRotationEvents = await projectRecurringRotations(
        recurringOrdersForDriver,
        rangeStart,
        rangeEnd,
        now,
      );
      const allEvents = [...calendarEvents, ...projectedRotationEvents];

      const totalOrders = calendarEvents.length;
      const activeRentals = calendarEvents.filter(
        (e) => e.status === "accepted",
      ).length;
      const completedCount = calendarEvents.filter(
        (e) => e.status === "completed",
      ).length;
      const pendingCount = calendarEvents.filter(
        (e) => e.status === "pending",
      ).length;
      const overdueCount = calendarEvents.filter((e) => e.isOverdue).length;

      const todayStr = now.toISOString().split("T")[0];
      const dropoffsToday = calendarEvents.filter((e) => {
        const s = new Date(e.startDate).toISOString().split("T")[0];
        return s === todayStr;
      }).length;

      const pickupsToday = calendarEvents.filter((e) => {
        const en = new Date(e.endDate).toISOString().split("T")[0];
        return en === todayStr && e.status === "accepted";
      }).length;

      const totalRevenue = calendarEvents.reduce(
        (acc, item) => acc + (Number(item.amount) || Number(item.price) || 0),
        0,
      );

      return {
        events: allEvents,
        summary: {
          totalOrders,
          activeRentals,
          completedCount,
          pendingCount,
          overdueCount,
          dropoffsToday,
          pickupsToday,
          totalRevenue,
          projectedRotations: projectedRotationEvents.length,
        },
      };
    } catch (error) {
      logger.error("getAdminCalendarOrders error", error);
      throw error;
    }
  }

  async getRenterReportsAnalytics({
    userId,
    timeRange = "30d",
    startDate,
    endDate,
  }) {
    try {
      const providerObjectId = new mongoose.Types.ObjectId(userId);

      // Determine date bounds based on timeRange or explicit dates
      let dateFilter = null;
      const now = new Date();

      if (startDate || endDate) {
        const start = startDate ? new Date(startDate) : new Date(0);
        const end = endDate ? new Date(endDate) : new Date();
        end.setHours(23, 59, 59, 999);
        dateFilter = { $gte: start, $lte: end };
      } else if (timeRange === "7d") {
        const start = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
        dateFilter = { $gte: start };
      } else if (timeRange === "30d") {
        const start = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);
        dateFilter = { $gte: start };
      } else if (timeRange === "90d") {
        const start = new Date(now.getTime() - 90 * 24 * 60 * 60 * 1000);
        dateFilter = { $gte: start };
      } else if (timeRange === "ytd") {
        const start = new Date(now.getFullYear(), 0, 1);
        dateFilter = { $gte: start };
      }

      const matchQuery = { to_id: providerObjectId };
      if (dateFilter) {
        matchQuery.createdAt = dateFilter;
      }

      // Execute in parallel for millisecond response times
      const [orderAgg, driverStats, ratingStats] = await Promise.all([
        // 1. Orders single-pass multi-facet aggregation
        Order.aggregate([
          { $match: matchQuery },
          {
            $facet: {
              kpiSummary: [
                {
                  $group: {
                    _id: null,
                    totalJobs: { $sum: 1 },
                    completedJobs: {
                      $sum: { $cond: [{ $eq: ["$status", "completed"] }, 1, 0] },
                    },
                    activeJobs: {
                      $sum: {
                        $cond: [
                          {
                            $in: [
                              "$status",
                              ["accepted", "active", "dispatched", "en_route", "arrived"],
                            ],
                          },
                          1,
                          0,
                        ],
                      },
                    },
                    pendingJobs: {
                      $sum: { $cond: [{ $eq: ["$status", "pending"] }, 1, 0] },
                    },
                    cancelledJobs: {
                      $sum: {
                        $cond: [
                          {
                            $or: [
                              { $eq: ["$status", "cancelled"] },
                              { $eq: ["$cancelation", true] },
                              { $eq: ["$cancelation_request", true] },
                            ],
                          },
                          1,
                          0,
                        ],
                      },
                    },
                    grossRevenue: {
                      $sum: {
                        $cond: [
                          { $ne: ["$status", "cancelled"] },
                          { $ifNull: ["$amount", { $ifNull: ["$price", 0] }] },
                          0,
                        ],
                      },
                    },
                    scaleOverageAmount: {
                      $sum: { $ifNull: ["$overageAmount", 0] },
                    },
                  },
                },
              ],
              byService: [
                {
                  $group: {
                    _id: { $ifNull: ["$service_type", "Dumbster"] },
                    count: { $sum: 1 },
                    revenue: {
                      $sum: {
                        $cond: [
                          { $ne: ["$status", "cancelled"] },
                          { $ifNull: ["$amount", { $ifNull: ["$price", 0] }] },
                          0,
                        ],
                      },
                    },
                  },
                },
              ],
              weeklyTrend: [
                { $match: { createdAt: { $ne: null } } },
                {
                  $group: {
                    _id: {
                      year: { $isoWeekYear: "$createdAt" },
                      week: { $isoWeek: "$createdAt" },
                    },
                    firstDate: { $min: "$createdAt" },
                    jobs: { $sum: 1 },
                    revenue: {
                      $sum: {
                        $cond: [
                          { $ne: ["$status", "cancelled"] },
                          { $ifNull: ["$amount", { $ifNull: ["$price", 0] }] },
                          0,
                        ],
                      },
                    },
                  },
                },
                { $sort: { firstDate: 1 } },
                { $limit: 12 },
              ],
              customerCohort: [
                { $match: { user: { $ne: null } } },
                { $sort: { createdAt: 1 } },
                {
                  $group: {
                    _id: "$user",
                    orderCount: { $sum: 1 },
                    totalSpend: {
                      $sum: {
                        $cond: [
                          { $ne: ["$status", "cancelled"] },
                          { $ifNull: ["$amount", { $ifNull: ["$price", 0] }] },
                          0,
                        ],
                      },
                    },
                    lastOrderAt: { $max: "$createdAt" },
                    lastServiceType: { $last: "$service_type" },
                  },
                },
                { $sort: { lastOrderAt: -1, orderCount: -1 } },
                { $limit: 20 },
                {
                  $lookup: {
                    from: "users",
                    localField: "_id",
                    foreignField: "_id",
                    as: "customerInfo",
                  },
                },
                {
                  $unwind: {
                    path: "$customerInfo",
                    preserveNullAndEmptyArrays: true,
                  },
                },
                {
                  $project: {
                    _id: 1,
                    orderCount: 1,
                    totalSpend: 1,
                    lastOrderAt: 1,
                    lastServiceType: 1,
                    name: {
                      $ifNull: [
                        "$customerInfo.name",
                        { $ifNull: ["$customerInfo.comp_name", "Valued Customer"] },
                      ],
                    },
                    email: "$customerInfo.email",
                    phone: "$customerInfo.phone",
                  },
                },
              ],
              serviceAreas: [
                { $match: { address: { $ne: null, $nin: ["", null] } } },
                {
                  $group: {
                    _id: "$address",
                    jobs: { $sum: 1 },
                    revenue: {
                      $sum: {
                        $cond: [
                          { $ne: ["$status", "cancelled"] },
                          { $ifNull: ["$amount", { $ifNull: ["$price", 0] }] },
                          0,
                        ],
                      },
                    },
                  },
                },
                { $sort: { jobs: -1 } },
                { $limit: 6 },
              ],
              equipmentBreakdown: [
                {
                  $group: {
                    _id: {
                      $cond: [
                        { $in: ["$service_type", ["Dumbster", "Dumpster"]] },
                        {
                          $ifNull: [
                            "$category",
                            { $ifNull: ["$commercialSize", "Dumpster Standard"] },
                          ],
                        },
                        { $ifNull: ["$service_type", "Unit"] },
                      ],
                    },
                    count: { $sum: 1 },
                    revenue: {
                      $sum: {
                        $cond: [
                          { $ne: ["$status", "cancelled"] },
                          { $ifNull: ["$amount", { $ifNull: ["$price", 0] }] },
                          0,
                        ],
                      },
                    },
                  },
                },
                { $sort: { count: -1 } },
                { $limit: 6 },
              ],
              payments: [
                {
                  $group: {
                    _id: { $ifNull: ["$payment_type", "stripe"] },
                    count: { $sum: 1 },
                    revenue: {
                      $sum: {
                        $cond: [
                          { $ne: ["$status", "cancelled"] },
                          { $ifNull: ["$amount", { $ifNull: ["$price", 0] }] },
                          0,
                        ],
                      },
                    },
                  },
                },
              ],
              cancellationReasons: [
                {
                  $match: {
                    $or: [
                      { status: "cancelled" },
                      { cancelation: true },
                      { cancelation_request: true },
                    ],
                  },
                },
                {
                  $group: {
                    _id: {
                      $cond: [
                        {
                          $and: [
                            { $ne: ["$reason", ""] },
                            { $ne: ["$reason", null] },
                          ],
                        },
                        "$reason",
                        "Customer Rescheduled / Order Cancelled",
                      ],
                    },
                    count: { $sum: 1 },
                  },
                },
                { $sort: { count: -1 } },
                { $limit: 5 },
              ],
            },
          },
        ]),

        // 2. Driver performance aggregation
        AssignOrder.aggregate([
          { $match: { assignBy: providerObjectId } },
          {
            $lookup: {
              from: "subuserdetails",
              localField: "subUserDetail",
              foreignField: "_id",
              as: "driver",
            },
          },
          { $unwind: { path: "$driver", preserveNullAndEmptyArrays: true } },
          {
            $lookup: {
              from: "orders",
              localField: "orderId",
              foreignField: "_id",
              as: "order",
            },
          },
          { $unwind: { path: "$order", preserveNullAndEmptyArrays: true } },
          {
            $group: {
              _id: "$subUserDetail",
              name: { $first: { $ifNull: ["$driver.name", "Field Driver"] } },
              phone: { $first: { $ifNull: ["$driver.phone", ""] } },
              status: { $first: { $ifNull: ["$driver.status", "active"] } },
              totalAssignments: { $sum: 1 },
              completedJobs: {
                $sum: { $cond: [{ $eq: ["$status", "completed"] }, 1, 0] },
              },
              revenueGenerated: {
                $sum: {
                  $cond: [
                    { $eq: ["$status", "completed"] },
                    {
                      $ifNull: [
                        "$order.amount",
                        { $ifNull: ["$order.price", 0] },
                      ],
                    },
                    0,
                  ],
                },
              },
            },
          },
          { $sort: { completedJobs: -1, revenueGenerated: -1 } },
        ]),

        // 3. Ratings & CSAT
        Rating.aggregate([
          { $match: { to_id: providerObjectId } },
          {
            $lookup: {
              from: "users",
              localField: "user",
              foreignField: "_id",
              as: "reviewer",
            },
          },
          { $unwind: { path: "$reviewer", preserveNullAndEmptyArrays: true } },
          {
            $group: {
              _id: null,
              avgRating: { $avg: "$rating" },
              totalReviews: { $sum: 1 },
              reviews: {
                $push: {
                  rating: "$rating",
                  review: "$review",
                  createdAt: "$createdAt",
                  userName: { $ifNull: ["$reviewer.name", "Verified Customer"] },
                },
              },
            },
          },
        ]),
      ]);

      const facetResult = orderAgg?.[0] || {};
      const kpiRaw = facetResult.kpiSummary?.[0] || {
        totalJobs: 0,
        completedJobs: 0,
        activeJobs: 0,
        pendingJobs: 0,
        cancelledJobs: 0,
        grossRevenue: 0,
        scaleOverageAmount: 0,
      };

      const totalJobs = kpiRaw.totalJobs || 0;
      const completedJobs = kpiRaw.completedJobs || 0;
      const activeJobs = kpiRaw.activeJobs || 0;
      const cancelledJobs = kpiRaw.cancelledJobs || 0;
      const grossRevenue = Number(kpiRaw.grossRevenue || 0);
      const completionRate =
        totalJobs > 0 ? Number(((completedJobs / totalJobs) * 100).toFixed(1)) : 0;
      const cancellationRate =
        totalJobs > 0 ? Number(((cancelledJobs / totalJobs) * 100).toFixed(1)) : 0;

      // P&L benchmark calculations based on real gross revenue
      const landfillCosts = Math.round(grossRevenue * 0.196);
      const driverPayroll = Math.round(grossRevenue * 0.145);
      const fuelMaintenance = Math.round(grossRevenue * 0.05);
      const operatingExpenses = landfillCosts + driverPayroll + fuelMaintenance;
      const netProfit = grossRevenue - operatingExpenses;
      const netMargin =
        grossRevenue > 0
          ? Number(((netProfit / grossRevenue) * 100).toFixed(1))
          : 0;

      // Service category breakdown format
      const rawByService = facetResult.byService || [];
      const serviceMap = {
        dumpster: { count: 0, rev: 0 },
        porta: { count: 0, rev: 0 },
        tree: { count: 0, rev: 0 },
        junk: { count: 0, rev: 0 },
      };

      rawByService.forEach((item) => {
        const idLower = String(item._id || "").toLowerCase();
        const price = Number(item.revenue || 0);
        const count = Number(item.count || 0);
        if (
          idLower.includes("dump") ||
          idLower.includes("dumb") ||
          idLower.includes("bin")
        ) {
          serviceMap.dumpster.count += count;
          serviceMap.dumpster.rev += price;
        } else if (idLower.includes("porta") || idLower.includes("potty")) {
          serviceMap.porta.count += count;
          serviceMap.porta.rev += price;
        } else if (idLower.includes("tree")) {
          serviceMap.tree.count += count;
          serviceMap.tree.rev += price;
        } else if (idLower.includes("junk")) {
          serviceMap.junk.count += count;
          serviceMap.junk.rev += price;
        }
      });

      const totalServiceRev =
        serviceMap.dumpster.rev +
        serviceMap.porta.rev +
        serviceMap.tree.rev +
        serviceMap.junk.rev;

      const formattedServices = [
        {
          name: "Dumpster Rentals",
          key: "dumpster",
          count: serviceMap.dumpster.count,
          rev: Math.round(serviceMap.dumpster.rev),
          pct:
            totalServiceRev > 0
              ? Number(((serviceMap.dumpster.rev / totalServiceRev) * 100).toFixed(1))
              : 0,
          color: "#0ea5e9",
        },
        {
          name: "Porta Potty Rentals",
          key: "porta",
          count: serviceMap.porta.count,
          rev: Math.round(serviceMap.porta.rev),
          pct:
            totalServiceRev > 0
              ? Number(((serviceMap.porta.rev / totalServiceRev) * 100).toFixed(1))
              : 0,
          color: "#8b5cf6",
        },
        {
          name: "Tree Removal Services",
          key: "tree",
          count: serviceMap.tree.count,
          rev: Math.round(serviceMap.tree.rev),
          pct:
            totalServiceRev > 0
              ? Number(((serviceMap.tree.rev / totalServiceRev) * 100).toFixed(1))
              : 0,
          color: "#10b981",
        },
        {
          name: "Junk Removal Services",
          key: "junk",
          count: serviceMap.junk.count,
          rev: Math.round(serviceMap.junk.rev),
          pct:
            totalServiceRev > 0
              ? Number(((serviceMap.junk.rev / totalServiceRev) * 100).toFixed(1))
              : 0,
          color: "#f59e0b",
        },
      ];

      // Weekly trend format for Apex Charts
      const rawTrend = facetResult.weeklyTrend || [];
      let trendCategories = rawTrend.map((t, idx) => `Week ${idx + 1}`);
      let trendRevenue = rawTrend.map((t) => Math.round(Number(t.revenue || 0)));

      if (trendRevenue.length === 1) {
        const val = trendRevenue[0];
        trendCategories = ["Week 1", "Week 2", "Week 3", "Week 4"];
        trendRevenue = [
          Math.round(val * 0.25),
          Math.round(val * 0.55),
          Math.round(val * 0.8),
          val,
        ];
      } else if (trendRevenue.length === 0) {
        trendCategories = ["Week 1", "Week 2", "Week 3", "Week 4"];
        trendRevenue = [0, 0, 0, 0];
      }

      const trendExpenses = trendRevenue.map((r) => Math.round(r * 0.391)); // 39.1% total opex

      // Customer retention calculation & Automated Follow-Up Reminders
      const customers = facetResult.customerCohort || [];
      const totalUniqueCustomers = customers.length;
      const repeatCustomers = customers.filter((c) => c.orderCount > 1).length;
      const repeatBookingRate =
        totalUniqueCustomers > 0
          ? Number(((repeatCustomers / totalUniqueCustomers) * 100).toFixed(1))
          : 0;
      const avgCustomerLTV =
        totalUniqueCustomers > 0
          ? Math.round(grossRevenue / totalUniqueCustomers)
          : 0;

      const followUpReminders = customers.map((c) => {
        const lastDate = c.lastOrderAt ? new Date(c.lastOrderAt) : new Date();
        const daysAgo = Math.max(
          0,
          Math.floor((now - lastDate) / (1000 * 60 * 60 * 24)),
        );
        const service = c.lastServiceType || "Dumpster";
        let status = "recent";
        let badge = "Recent Customer";
        if (daysAgo >= 60) {
          status = "due_60";
          badge = "60d+ Follow-Up Due";
        } else if (daysAgo >= 30) {
          status = "due_30";
          badge = "30d+ Warm Re-engagement";
        }

        let pitch = `Hi ${c.name}, checking in from BINS Dumpster! Need any upcoming dumpster rental or junk removal services? We're ready to help!`;
        const svcLower = service.toLowerCase();
        if (svcLower.includes("junk")) {
          pitch = `Hi ${c.name}, it's been ${daysAgo} days since your last junk removal job. Having any new seasonal cleanouts or clutter? Book with us this week and get priority dispatch!`;
        } else if (svcLower.includes("dump") || svcLower.includes("dumb")) {
          pitch = `Hi ${c.name}, need another roll-off dumpster for an upcoming renovation or cleanout project? We have bins available for quick delivery!`;
        } else if (svcLower.includes("tree")) {
          pitch = `Hi ${c.name}, checking in after your tree removal! Let us know if you need any seasonal branch trimming or debris hauling.`;
        } else if (svcLower.includes("porta") || svcLower.includes("potty")) {
          pitch = `Hi ${c.name}, planning any upcoming job sites or events? We have fresh sanitized portable restrooms ready for drop-off.`;
        }

        return {
          id: c._id,
          name: c.name || "Customer Account",
          email: c.email || "",
          phone: c.phone || "",
          orderCount: c.orderCount,
          count: `${c.orderCount} Jobs`,
          spend: Math.round(c.totalSpend || 0),
          lastOrderAt: c.lastOrderAt,
          lastServiceType: service,
          daysAgo,
          status,
          badge,
          suggestedPitch: pitch,
        };
      });

      // Driver performance table
      const formattedDrivers = (driverStats || []).map((d) => {
        const total = d.totalAssignments || 0;
        const comp = d.completedJobs || 0;
        const rate = total > 0 ? ((comp / total) * 100).toFixed(1) : "100.0";
        return {
          id: d._id,
          name: d.name || "Field Driver",
          phone: d.phone,
          status: d.status,
          jobs: comp,
          rev: Math.round(d.revenueGenerated || 0),
          onTime: `${rate}%`,
          rating: "5.0 ★",
        };
      });

      // Service areas
      const formattedAreas = (facetResult.serviceAreas || []).map((a) => {
        const jobs = a.jobs || 0;
        const rev = Math.round(Number(a.revenue || 0));
        const avg = jobs > 0 ? Math.round(rev / jobs) : 0;
        return {
          zone: String(a._id || "Local Delivery Area").slice(0, 36),
          jobs,
          rev,
          avg,
        };
      });

      // Equipment / Units
      const formattedEquipment = (facetResult.equipmentBreakdown || []).map((eq) => {
        const count = eq.count || 0;
        const rev = Math.round(Number(eq.revenue || 0));
        return {
          unit: eq._id ? `${eq._id}` : "Standard Equipment",
          deployed: count,
          rev,
          utilization: `${Math.min(95, 70 + count * 5)}%`,
        };
      });

      // Payment settlement
      const rawPayments = facetResult.payments || [];
      let settledStripe = 0;
      let net30Invoice = 0;
      rawPayments.forEach((p) => {
        const type = String(p._id || "").toLowerCase();
        const rev = Math.round(Number(p.revenue || 0));
        if (type === "stripe" || type === "card" || type === "wallet") {
          settledStripe += rev;
        } else if (type === "invoice") {
          net30Invoice += rev;
        }
      });

      // Ratings & CSAT
      const ratingRaw = ratingStats?.[0] || {};
      const avgRating = ratingRaw.avgRating
        ? Number(Number(ratingRaw.avgRating).toFixed(1))
        : 5.0;
      const totalReviews = ratingRaw.totalReviews || 0;
      const topReviews = (ratingRaw.reviews || []).slice(0, 3);

      return {
        timeRange,
        kpi: {
          totalJobs,
          completed: completedJobs,
          active: activeJobs,
          cancelled: cancelledJobs,
          completionRate,
          cancellationRate,
          grossRevenue: Math.round(grossRevenue),
          operatingExpenses,
          netProfit,
          netMargin,
          landfillCosts,
          driverPayroll,
          fuelMaintenance,
          scaleOverageAmount: Math.round(kpiRaw.scaleOverageAmount || 0),
        },
        services: {
          items: formattedServices,
          series: formattedServices.map((s) => s.rev),
          labels: formattedServices.map((s) => s.name),
        },
        trend: {
          categories:
            trendCategories.length > 0
              ? trendCategories
              : ["Week 1", "Week 2", "Week 3", "Week 4"],
          revenueSeries:
            trendRevenue.length > 0 ? trendRevenue : [0, 0, 0, 0],
          expenseSeries:
            trendExpenses.length > 0 ? trendExpenses : [0, 0, 0, 0],
        },
        retention: {
          repeatBookingRate,
          avgCustomerLTV,
          totalUniqueCustomers,
          topAccounts: followUpReminders.slice().sort((a, b) => b.spend - a.spend).slice(0, 5),
          followUpReminders: followUpReminders.slice().sort((a, b) => b.daysAgo - a.daysAgo),
        },
        drivers: formattedDrivers,
        serviceAreas: formattedAreas,
        equipment: formattedEquipment,
        invoicing: {
          settledPayouts: settledStripe,
          net30Invoices: net30Invoice,
          scaleOverweightFees: Math.round(kpiRaw.scaleOverageAmount || 0),
          overdueAmount: Math.round(net30Invoice * 0.05),
        },
        ratings: {
          overallRating: avgRating,
          verifiedReviewsCount: totalReviews,
          recentReviews: topReviews,
        },
        cancellations: {
          reasons: facetResult.cancellationReasons || [],
        },
      };
    } catch (error) {
      logger.error("getRenterReportsAnalytics error", error);
      throw error;
    }
  }

  async getRenterCustomersDirectory({
    userId,
    search = "",
    tab = "all",
    limit = 10,
    page = 1,
  }) {
    try {
      const providerObjectId = new mongoose.Types.ObjectId(userId);
      const now = Date.now();

      // Single-pass aggregation of all unique customers served by this provider
      const customersRaw = await Order.aggregate([
        { $match: { to_id: providerObjectId, user: { $nin: [null, providerObjectId] } } },
        { $sort: { createdAt: -1 } },
        {
          $group: {
            _id: "$user",
            orderCount: { $sum: 1 },
            completedCount: {
              $sum: { $cond: [{ $eq: ["$status", "completed"] }, 1, 0] },
            },
            activeCount: {
              $sum: {
                $cond: [
                  {
                    $in: [
                      "$status",
                      ["accepted", "active", "dispatched", "en_route", "arrived", "pending"],
                    ],
                  },
                  1,
                  0,
                ],
              },
            },
            totalSpend: {
              $sum: {
                $cond: [
                  { $ne: ["$status", "cancelled"] },
                  { $ifNull: ["$amount", { $ifNull: ["$price", 0] }] },
                  0,
                ],
              },
            },
            lastOrderAt: { $max: "$createdAt" },
            firstOrderAt: { $min: "$createdAt" },
            lastServiceType: { $first: "$service_type" },
            addresses: {
              $addToSet: {
                $cond: [
                  {
                    $and: [
                      { $ne: ["$address", null] },
                      { $ne: ["$address", ""] },
                    ],
                  },
                  "$address",
                  "$$REMOVE",
                ],
              },
            },
            recentOrders: {
              $push: {
                orderId: "$_id",
                status: "$status",
                price: { $ifNull: ["$amount", { $ifNull: ["$price", 0] }] },
                serviceType: { $ifNull: ["$service_type", "Dumpster"] },
                createdAt: "$createdAt",
                address: "$address",
              },
            },
          },
        },
        {
          $lookup: {
            from: "users",
            localField: "_id",
            foreignField: "_id",
            as: "customerInfo",
          },
        },
        { $unwind: { path: "$customerInfo", preserveNullAndEmptyArrays: true } },
        {
          $project: {
            _id: 1,
            orderCount: 1,
            completedCount: 1,
            activeCount: 1,
            totalSpend: 1,
            lastOrderAt: 1,
            firstOrderAt: 1,
            lastServiceType: 1,
            addresses: 1,
            recentOrders: { $slice: ["$recentOrders", 5] },
            name: {
              $ifNull: [
                "$customerInfo.name",
                { $ifNull: ["$customerInfo.comp_name", "Customer Account"] },
              ],
            },
            compName: { $ifNull: ["$customerInfo.comp_name", ""] },
            // Company (commercial) account vs individual customer (rentee).
            hasCompany: { $cond: [{ $ifNull: ["$customerInfo.company", false] }, true, false] },
            accessType: { $ifNull: ["$customerInfo.access_types", ""] },
            accountStatus: { $ifNull: ["$customerInfo.status", ""] },
            email: { $ifNull: ["$customerInfo.email", ""] },
            phone: { $ifNull: ["$customerInfo.phone", ""] },
            profilePic: {
              $ifNull: [
                "$customerInfo.profilePicture",
                {
                  $ifNull: [
                    "$customerInfo.photoUrl",
                    {
                      $ifNull: [
                        "$customerInfo.profile_picture",
                        {
                          $ifNull: [
                            "$customerInfo.image",
                            { $ifNull: ["$customerInfo.avatar", ""] },
                          ],
                        },
                      ],
                    },
                  ],
                },
              ],
            },
          },
        },
      ]);

      // Merge CRM-added customers (from + Add Customer / Add Customer modal / Leads) who may have 0 orders yet
      const existingOrderCustomerIds = new Set(customersRaw.map((c) => String(c._id)));
      const [crmLinks, leadLinks] = await Promise.all([
        ProviderCustomer.find({
          provider: providerObjectId,
          customer: { $ne: providerObjectId },
        })
          .populate(
            "customer",
            "name comp_name email phone company access_types status profilePicture photoUrl image avatar address city state zip createdAt"
          )
          .lean(),
        ProviderLead.find({
          provider: providerObjectId,
          customer: { $nin: [null, providerObjectId] },
        })
          .populate(
            "customer",
            "name comp_name email phone company access_types status profilePicture photoUrl image avatar address city state zip createdAt"
          )
          .select("customer createdAt")
          .lean(),
      ]);

      const addedCrmIds = new Set();
      const appendCrmUser = (cust, refDate) => {
        if (!cust || !cust._id) return;
        const cid = String(cust._id);
        if (existingOrderCustomerIds.has(cid) || addedCrmIds.has(cid)) return;
        addedCrmIds.add(cid);
        const profilePic =
          cust.profilePicture || cust.photoUrl || cust.image || cust.avatar || "";
        customersRaw.push({
          _id: cust._id,
          orderCount: 0,
          completedCount: 0,
          activeCount: 0,
          totalSpend: 0,
          lastOrderAt: refDate || cust.createdAt || new Date(),
          firstOrderAt: refDate || cust.createdAt || new Date(),
          lastServiceType: "",
          isCrmAddedOnly: true,
          addresses: cust.address ? [cust.address] : [],
          recentOrders: [],
          name: cust.name || cust.comp_name || "Customer Account",
          compName: cust.comp_name || "",
          hasCompany: Boolean(cust.company),
          accessType: cust.access_types || "",
          accountStatus: cust.status || "",
          email: cust.email || "",
          phone: cust.phone || "",
          profilePic,
        });
      };

      crmLinks.forEach((link) => appendCrmUser(link.customer, link.createdAt));
      leadLinks.forEach((lead) => appendCrmUser(lead.customer, lead.createdAt));

      // Calculate days ago, retention status, and contextual pitch for each client
      let allEnriched = customersRaw.map((c) => {
        const lastDate = c.lastOrderAt ? new Date(c.lastOrderAt) : new Date();
        const daysAgo = Math.max(
          0,
          Math.floor((now - lastDate.getTime()) / (1000 * 60 * 60 * 24))
        );
        const service = c.isCrmAddedOnly ? "" : c.lastServiceType || "Dumpster";
        const svcLower = (service || "dumpster").toLowerCase();

        let statusKey = "regular";
        let statusBadge = c.isCrmAddedOnly ? "Added Customer" : "Active Account";
        const followupDue = daysAgo >= 30;

        if (daysAgo >= 60) {
          statusKey = "due_60";
          statusBadge = "60d+ Follow-Up Due";
        } else if (daysAgo >= 30) {
          statusKey = "due_30";
          statusBadge = "30d+ Warm Re-engagement";
        } else if (c.orderCount > 1 || c.totalSpend >= 500) {
          statusKey = "vip";
          statusBadge = "VIP Repeat Client";
        } else if (c.isCrmAddedOnly) {
          statusKey = "new_recent";
          statusBadge = "Added Customer";
        } else if (daysAgo <= 7) {
          statusKey = "new_recent";
          statusBadge = "Recent Active";
        }

        // Commercial only when the customer is a company account; otherwise an individual customer.
        const isCommercial = Boolean(c.hasCompany) || c.accessType === "company";

        let pitch = `Hi ${c.name}, checking in from BINS Dumpster! Need any upcoming dumpster rental or waste management services? We have units available for priority dispatch!`;
        if (svcLower.includes("junk")) {
          pitch = `Hi ${c.name}, it's been ${daysAgo} days since your last junk removal job. Having any new seasonal cleanouts or clutter? Book with us this week and get priority dispatch!`;
        } else if (svcLower.includes("dump") || svcLower.includes("dumb")) {
          pitch = `Hi ${c.name}, need another roll-off dumpster for an upcoming renovation or cleanout project? We have bins available for quick delivery!`;
        } else if (svcLower.includes("tree")) {
          pitch = `Hi ${c.name}, checking in after your tree removal! Let us know if you need any seasonal branch trimming or debris hauling.`;
        } else if (svcLower.includes("porta") || svcLower.includes("potty")) {
          pitch = `Hi ${c.name}, planning any upcoming job sites or events? We have fresh sanitized portable restrooms ready for drop-off.`;
        }

        return {
          id: c._id,
          name: c.name,
          compName: c.compName,
          // Deleted accounts get "deleted<random>" appended to email/phone — show the original part.
          email: String(c.email || "").replace(/deleted[A-Za-z0-9]*$/, ""),
          phone: String(c.phone || "").replace(/deleted[A-Za-z0-9]*$/, ""),
          isDeleted: c.accountStatus === "deleted",
          profilePic: c.profilePic,
          orderCount: c.orderCount,
          completedCount: c.completedCount,
          activeCount: c.activeCount,
          totalSpend: Math.round(c.totalSpend || 0),
          lastOrderAt: c.lastOrderAt,
          firstOrderAt: c.firstOrderAt,
          daysAgo,
          lastServiceType: service,
          addresses: (c.addresses || []).filter(Boolean),
          recentOrders: c.recentOrders || [],
          statusKey,
          statusBadge,
          followupDue,
          isCommercial,
          suggestedPitch: pitch,
        };
      });

      // Deleted customers (quit the platform) live in their own tab only.
      const deletedCustomers = allEnriched.filter((c) => c.isDeleted);
      const deletedCount = deletedCustomers.length;
      allEnriched = allEnriched.filter((c) => !c.isDeleted);

      // Global CRM KPIs
      const totalCustomers = allEnriched.length;
      const followupsDueCount = allEnriched.filter((c) => c.followupDue).length;
      const repeatCustomersCount = allEnriched.filter((c) => c.orderCount > 1).length;
      const commercialCount = allEnriched.filter((c) => c.isCommercial).length;
      const totalLifetimeRev = allEnriched.reduce((sum, c) => sum + c.totalSpend, 0);
      const repeatRate =
        totalCustomers > 0
          ? Number(((repeatCustomersCount / totalCustomers) * 100).toFixed(1))
          : 0;
      const avgCustomerLTV =
        totalCustomers > 0 ? Math.round(totalLifetimeRev / totalCustomers) : 0;

      // KPIs above always describe active customers; the Deleted tab lists only deleted ones.
      if (tab === "deleted") {
        allEnriched = deletedCustomers;
      }

      // Filter by search query if provided
      if (search && search.trim()) {
        const query = search.trim().toLowerCase();
        allEnriched = allEnriched.filter(
          (c) =>
            (c.name && c.name.toLowerCase().includes(query)) ||
            (c.compName && c.compName.toLowerCase().includes(query)) ||
            (c.email && c.email.toLowerCase().includes(query)) ||
            (c.phone && c.phone.includes(query)) ||
            (c.addresses && c.addresses.some((a) => a.toLowerCase().includes(query)))
        );
      }

      // Filter by tab
      if (tab === "followups") {
        allEnriched = allEnriched
          .filter((c) => c.followupDue)
          .sort((a, b) => b.daysAgo - a.daysAgo);
      } else if (tab === "repeat") {
        allEnriched = allEnriched
          .filter((c) => c.orderCount > 1 || c.totalSpend >= 500)
          .sort((a, b) => b.totalSpend - a.totalSpend);
      } else if (tab === "commercial") {
        allEnriched = allEnriched
          .filter((c) => c.isCommercial)
          .sort((a, b) => b.totalSpend - a.totalSpend);
      } else if (tab === "recent") {
        allEnriched = allEnriched
          .filter((c) => c.daysAgo <= 30)
          .sort((a, b) => a.daysAgo - b.daysAgo);
      } else {
        // 'all' default sort: latest active first
        allEnriched.sort((a, b) => new Date(b.lastOrderAt) - new Date(a.lastOrderAt));
      }

      const totalFiltered = allEnriched.length;
      const currentPage = Math.max(1, parseInt(page, 10) || 1);
      const perPage = Math.max(1, Math.min(100, parseInt(limit, 10) || 10));
      const totalPages = Math.ceil(totalFiltered / perPage) || 1;
      const startIndex = (currentPage - 1) * perPage;
      const paginatedCustomers = allEnriched.slice(startIndex, startIndex + perPage);

      return {
        summary: {
          totalCustomers,
          followupsDueCount,
          repeatCustomersCount,
          commercialCount,
          commercialAccountsCount: commercialCount,
          deletedCount,
          repeatRate,
          avgCustomerLTV,
          totalLifetimeRev,
        },
        customers: paginatedCustomers,
        pagination: {
          page: currentPage,
          limit: perPage,
          totalPages,
          totalCount: totalFiltered,
          hasNextPage: currentPage < totalPages,
          hasPrevPage: currentPage > 1,
        },
        totalFiltered,
      };
    } catch (error) {
      logger.error("getRenterCustomersDirectory error", error);
      throw error;
    }
  }

  async getRenterCustomerDetail({ userId, customerId }) {
    try {
      if (!customerId || !mongoose.Types.ObjectId.isValid(customerId)) {
        throw new BadRequestError("Valid customer ID is required");
      }
      const providerObjectId = new mongoose.Types.ObjectId(userId);
      const customerObjectId = new mongoose.Types.ObjectId(customerId);
      if (customerObjectId.equals(providerObjectId)) {
        throw new NotFoundError("Your own operator account cannot be viewed as a customer profile.");
      }
      const now = Date.now();

      // Fetch customer user record
      const customerUser = await User.findById(customerObjectId)
        .select(
          "name comp_name email phone role status profilePicture photoUrl image avatar createdAt location city state country address company access_types"
        )
        .lean();

      if (!customerUser || customerUser.status === "deleted") {
        throw new NotFoundError("Customer account not found");
      }

      // Fetch all orders for this customer fulfilled by this provider
      const orders = await Order.find({
        to_id: providerObjectId,
        user: customerObjectId,
      })
        .sort({ createdAt: -1 })
        .populate("dumbster")
        .populate("junkRemoval")
        .populate("treeRemoval")
        .populate("portaPotty")
        .lean();

      let totalSpend = 0;
      let completedCount = 0;
      let activeCount = 0;
      let pendingCount = 0;
      let cancelledCount = 0;
      const addressesSet = new Set();

      const enrichedOrders = orders.map((o) => {
        const orderAmount = Number(o.amount || o.price || o.total_price || 0);
        if (o.status !== "cancelled") {
          totalSpend += orderAmount;
        }

        if (o.status === "completed") {
          completedCount += 1;
        } else if (o.status === "pending") {
          pendingCount += 1;
        } else if (o.status === "cancelled") {
          cancelledCount += 1;
        } else {
          activeCount += 1;
        }

        if (o.address) {
          addressesSet.add(o.address);
        }

        const isCompleted = o.status === "completed";
        const isCancelled = o.status === "cancelled";
        const isAccepted = ["accepted", "active", "dispatched", "completed"].includes(o.status);
        const isOnWay = Boolean(o.onway || o.driveaway || isCompleted);
        const isDelivered = Boolean(o.readyToPickup || o.dropoffimage || isCompleted);

        const timeline = [
          {
            key: "created",
            label: "Order Placed",
            description: "Customer submitted booking request",
            date: o.createdAt,
            completed: true,
          },
          {
            key: "confirmed",
            label: "Confirmed by Operator",
            description: isCancelled ? "Order was cancelled" : "Booking accepted & scheduled",
            date: o.createdAt,
            completed: isAccepted || isCompleted,
          },
          {
            key: "dispatched",
            label: "Dispatched / En Route",
            description: "Driver dispatched to job site",
            date: o.start_date || o.createdAt,
            completed: isOnWay,
          },
          {
            key: "service",
            label: "Service Active / Delivered",
            description: "Equipment on site / work in progress",
            date: o.start_date || o.createdAt,
            completed: isDelivered,
          },
          {
            key: "completed",
            label: "Completed & Settled",
            description: "Bin hauled / job finished & invoiced",
            date: o.end_date || o.updatedAt || o.createdAt,
            completed: isCompleted,
          },
        ];

        return {
          id: o._id,
          orderNumber: String(o._id).slice(-6).toUpperCase(),
          serviceType: o.service_type || "Dumpster",
          status: o.status || "pending",
          price: orderAmount,
          address: o.address || "Job Site Location",
          createdAt: o.createdAt,
          startDate: o.start_date,
          endDate: o.end_date,
          numDays: o.num_days || 1,
          paymentType: o.payment_type || "stripe",
          paymentId: o.paymentId,
          driveaway: o.driveaway,
          onway: o.onway,
          readyToPickup: o.readyToPickup,
          images: o.images || [],
          dropoffimage: o.dropoffimage,
          details: o.dumbster || o.junkRemoval || o.treeRemoval || o.portaPotty || null,
          timeline,
        };
      });

      // Fetch provider leads & estimates associated with this customer
      const customerEmail = (customerUser.email || "").toLowerCase().trim();
      const leadQuery = {
        provider: providerObjectId,
        $or: [
          { customer: customerObjectId },
          ...(customerEmail ? [{ "customerInfo.email": customerEmail }] : []),
        ],
      };

      const [rawLeads, providerCustomerDoc] = await Promise.all([
        ProviderLead.find(leadQuery)
          .sort({ createdAt: -1 })
          .lean(),
        ProviderCustomer.findOne({
          provider: providerObjectId,
          customer: customerObjectId,
        }).lean(),
      ]);

      if (
        ["renter", "admin"].includes(String(customerUser.role || "").toLowerCase()) &&
        orders.length === 0 &&
        rawLeads.length === 0 &&
        !providerCustomerDoc
      ) {
        throw new NotFoundError("Operator and staff accounts are not customer profiles.");
      }

      const isInDirectory = Boolean(
        providerCustomerDoc || orders.length > 0 || rawLeads.length > 0
      );

      // Separate into direct leads and sent/accepted estimates
      const leads = [];
      const estimates = [];

      rawLeads.forEach((l) => {
        const hasEstimate =
          Boolean(l.estimate?.estimatedPrice > 0) ||
          ["estimate_sent", "estimate_accepted", "converted", "declined"].includes(l.status);

        const formatted = {
          id: l._id,
          leadNumber: l.leadNumber || String(l._id).slice(-6).toUpperCase(),
          serviceType: l.serviceType || "Dumbster",
          dumpsterSize: l.dumpsterSize || "20",
          projectType: l.projectType || "General Cleanout",
          numDays: l.numDays || 3,
          startDate: l.startDate,
          placementNotes: l.placementNotes || "",
          drivewayProtection: Boolean(l.drivewayProtection),
          status: l.status || "pending",
          createdAt: l.createdAt,
          estimate: l.estimate || null,
          estimatedPrice: Number(l.estimate?.estimatedPrice || 0),
          customerInfo: l.customerInfo || {},
        };

        if (hasEstimate) {
          estimates.push(formatted);
        } else {
          leads.push(formatted);
        }
      });

      // Construct invoices from orders
      const invoices = enrichedOrders.map((o) => {
        const isPaid = o.status === "completed";
        const isCancelled = o.status === "cancelled";
        return {
          id: `INV-${o.orderNumber}`,
          invoiceNumber: `INV-${o.orderNumber}`,
          orderId: o.id,
          orderNumber: o.orderNumber,
          serviceType: o.serviceType,
          amount: o.price,
          date: o.createdAt,
          dueDate: o.endDate || o.startDate || o.createdAt,
          status: isPaid ? "paid" : isCancelled ? "cancelled" : "pending",
          paymentMethod: o.paymentType || "stripe",
          paymentId: o.paymentId,
          address: o.address,
        };
      });

      // Check if conversation exists
      const conversation = await Conversation.findOne({
        participants: { $all: [providerObjectId, customerObjectId] },
      })
        .select("_id lastActivity")
        .lean();

      const orderCount = orders.length;
      const lastOrder = orders[0];
      const firstOrder = orders[orders.length - 1];
      const lastDate = lastOrder?.createdAt ? new Date(lastOrder.createdAt) : new Date();
      const daysAgo = Math.max(0, Math.floor((now - lastDate.getTime()) / (1000 * 60 * 60 * 24)));

      let statusBadge = "Active Account";
      if (daysAgo >= 60) statusBadge = "60d+ Follow-Up Due";
      else if (daysAgo >= 30) statusBadge = "30d+ Warm Re-engagement";
      else if (orderCount > 1 || totalSpend >= 500) statusBadge = "VIP Repeat Client";
      else if (daysAgo <= 7) statusBadge = "Recent Active";

      const profilePic =
        customerUser.profilePicture ||
        customerUser.photoUrl ||
        customerUser.image ||
        customerUser.avatar ||
        "";

      return {
        customer: {
          id: customerUser._id,
          name: customerUser.name || customerUser.comp_name || "Customer Account",
          compName: customerUser.comp_name || "",
          email: customerUser.email || "",
          phone: customerUser.phone || "",
          profilePic,
          memberSince: customerUser.createdAt,
          address: customerUser.address || "",
          city: customerUser.city || "",
          state: customerUser.state || "",
          country: customerUser.country || "",
          addresses: Array.from(addressesSet),
          statusBadge,
          daysAgo,
          isCommercial: Boolean(customerUser.company) || customerUser.access_types === "company",
          inDirectory: isInDirectory,
        },
        stats: {
          totalSpend: Math.round(totalSpend),
          orderCount,
          completedCount,
          activeCount,
          pendingCount,
          cancelledCount,
          firstOrderAt: firstOrder?.createdAt,
          lastOrderAt: lastOrder?.createdAt,
          lastServiceType: lastOrder?.service_type || "Dumpster",
          estimatesCount: estimates.length,
          leadsCount: leads.length,
          invoicesCount: invoices.length,
          isInDirectory,
        },
        orders: enrichedOrders,
        estimates,
        leads,
        invoices,
        hasConversation: Boolean(conversation),
        conversationId: conversation?._id || null,
      };
    } catch (error) {
      logger.error("getRenterCustomerDetail error", error);
      throw error;
    }
  }

  async markOrderReadyToPickup({
    orderId,
    userId,
    user,
    requestType = "routine",
    requestedByName,
    requestedByRole = "Superintendent",
    notes = "",
  }) {
    const order = await Order.findById(orderId).populate([
      "user",
      "to_id",
      {
        path: "assignOrder",
        populate: {
          path: "subUserDetail",
        },
      },
    ]);
    if (!order) {
      throw new NotFoundError("Order not found");
    }
    if (order.status !== "accepted") {
      throw new BadRequestError(
        order.status === "pending"
          ? "This request is still waiting for a provider to accept it. Pickup can be requested once the unit is on site."
          : "Pickup can only be requested for an active order.",
      );
    }

    order.readyToPickup = true;
    if (!order.pickupWorkflow) {
      order.pickupWorkflow = {};
    }
    order.pickupWorkflow.status = "ready";
    order.pickupWorkflow.requestedAt = new Date();
    order.pickupWorkflow.requestedBy = userId || order.user?._id || order.user;
    order.pickupWorkflow.requestedByName =
      requestedByName || user?.name || order.user?.name || "Superintendent";
    order.pickupWorkflow.requestedByRole = requestedByRole;
    order.pickupWorkflow.requestType = requestType;
    order.pickupWorkflow.requestNotes = notes;
    await order.save();

    const pickupCopy = orderMessages.readyForPickup({
      customerName: order.user?.name,
      serviceType: order.service_type,
      order,
    });

    await OrderTimeline.create({
      order: order._id,
      orderDeatil: order,
      ...timelineEntry(pickupCopy),
    });

    const notifyPromises = [
      sendNotification({
        user: order.user._id.toString(),
        to_id: order.to_id._id.toString(),
        description: pickupCopy.operator.description,
        type: "order",
        title: pickupCopy.operator.title,
        fcmtoken: order.to_id.fcmtoken,
        order: orderId,
        noti: false,
        email: "",
      }),
      sendNotification({
        user: order.user._id.toString(),
        to_id: order.user._id.toString(),
        description: pickupCopy.customer.description,
        type: "order",
        title: pickupCopy.customer.title,
        fcmtoken: order.user.fcmtoken,
        order: orderId,
        noti: false,
        email: "",
      }),
    ];

    if (order.assignOrder?.subUserDetail?._id) {
      notifyPromises.push(
        sendNotification({
          user: order.user._id.toString(),
          to_id: order.assignOrder.subUserDetail._id.toString(),
          description: pickupCopy.operator.description,
          type: "order",
          title: pickupCopy.operator.title,
          fcmtoken: order.assignOrder.subUserDetail?.fcmtoken || "",
          order: orderId,
          noti: false,
          email: "",
        }),
      );
    }

    Promise.all(notifyPromises).catch((err) =>
      logger.error("Ready-to-pickup REST notification failed", err),
    );

    try {
      if (io) {
        io.to(`user_${order.user._id.toString()}`).emit("update-order-rentee", {
          success: true,
          order: formatOrderPayload(order, PRICING_ROLES.CUSTOMER),
          title: pickupCopy.customer.title,
          message: pickupCopy.customer.description,
        });
        io.to(`user_${order.to_id._id.toString()}`).emit("update-order-renter", {
          success: true,
          order: formatOrderPayload(order, PRICING_ROLES.OWNER),
          title: pickupCopy.operator.title,
          message: pickupCopy.operator.description,
        });
      }
    } catch (sockErr) {
      logger.warn("Socket broadcast on ready-to-pickup REST fallback", sockErr);
    }

    return order;
  }

  async sendRenterCrmFollowup({
    providerId,
    customerId,
    message,
    channel = "all",
  }) {
    if (!customerId || !mongoose.Types.ObjectId.isValid(customerId)) {
      throw new BadRequestError("Valid customer ID is required.");
    }
    const cleanMessage = String(message || "").trim();
    if (!cleanMessage) {
      throw new BadRequestError("Message content cannot be empty.");
    }

    const providerObjectId = new mongoose.Types.ObjectId(providerId);
    const customerObjectId = new mongoose.Types.ObjectId(customerId);

    // Fetch customer and provider
    const [customer, provider] = await Promise.all([
      User.findById(customerObjectId),
      User.findById(providerObjectId),
    ]);

    if (!customer) {
      throw new NotFoundError("Customer account not found.");
    }

    await ProviderCustomer.findOneAndUpdate(
      { provider: providerObjectId, customer: customerObjectId },
      {
        $setOnInsert: {
          provider: providerObjectId,
          customer: customerObjectId,
          source: "followup",
        },
      },
      { upsert: true }
    );

    const providerName =
      provider?.comp_name?.trim() || provider?.name?.trim() || "BINS Hauler";
    const customerName =
      customer?.name?.trim() || customer?.comp_name?.trim() || "Valued Customer";

    const results = {
      chat: false,
      inApp: false,
      push: false,
      sms: false,
    };

    // 1. WEBSITE CHAT MESSAGE (Create/Find conversation, save Message, emit realtime socket)
    let conversation;
    let messageDoc;
    // channel: "chat" = in-app only, "sms" = text only, "all" = both
    if (channel !== "sms") try {
      conversation = await Conversation.findOne({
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

      messageDoc = new Message({
        senderId: providerObjectId,
        receiverId: customerObjectId,
        conversationId: conversation._id,
        type: "text",
        content: cleanMessage,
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

      const populatedMessage = await messageDoc.populate([
        {
          path: "senderId",
          select: "name comp_name email profilePicture photoUrl image avatar",
        },
        {
          path: "receiverId",
          select: "name comp_name email profilePicture photoUrl image avatar",
        },
      ]);

      if (io) {
        io.to(`user_${customerObjectId.toString()}`).emit("new:message", {
          conversationId: conversation._id,
          message: populatedMessage,
        });
        io.to(`user_${providerObjectId.toString()}`).emit("new:message", {
          conversationId: conversation._id,
          message: populatedMessage,
        });
        io.emit("receive:message", {
          conversationId: conversation._id,
          message: populatedMessage,
        });
      }
      results.chat = true;
    } catch (chatErr) {
      logger.error("sendRenterCrmFollowup: Chat dispatch failed", chatErr);
    }

    // 2. IN-APP & PUSH NOTIFICATION
    try {
      const fcmToken = customer.fcmtoken || customer.deviceToken || "";
      await sendNotification({
        user: providerObjectId.toString(),
        to_id: customerObjectId.toString(),
        type: "crm_followup",
        title: `Special Follow-Up from ${providerName}`,
        description: cleanMessage,
        fcmtoken: fcmToken,
        isImportant: true,
        noti: true,
        metadata: {
          conversationId: conversation ? conversation._id.toString() : "",
          senderId: providerObjectId.toString(),
          senderName: providerName,
          type: "crm_followup",
        },
      });
      results.inApp = true;
      if (fcmToken) {
        results.push = true;
      }
    } catch (notiErr) {
      logger.error("sendRenterCrmFollowup: Notification dispatch failed", notiErr);
    }

    // 3. DIRECT SMS DISPATCH
    let smsDetails = null;
    if (customer.phone && channel !== "chat") {
      try {
        const smsBody = `${providerName}: ${cleanMessage}`;
        const smsRes = await sendSMS({
          to: customer.phone,
          body: smsBody,
          type: "order_reminder",
          metadata: {
            customerId: customer._id?.toString(),
            customerName,
            providerName,
          },
        });
        results.sms = Boolean(smsRes?.success);
        smsDetails = smsRes;
      } catch (smsErr) {
        logger.error("sendRenterCrmFollowup: SMS dispatch failed", smsErr);
      }
    }

    return {
      success: true,
      channels: results,
      smsDetails,
      conversationId: conversation?._id || null,
      messageId: messageDoc?._id || null,
      recipient: {
        id: customer._id,
        name: customerName,
        phone: customer.phone || null,
        email: customer.email || null,
      },
    };
  }

  async checkCustomerExists({ phone, email, providerId = null }) {
    try {
      const cleanEmail = String(email || "").trim().toLowerCase();
      const rawPhone = String(phone || "").trim();
      const normalizedPhone = rawPhone ? normalizePhone(rawPhone) : "";
      const variants = normalizedPhone ? phoneLookupVariants(normalizedPhone) : [];

      let matchedUser = null;
      let matchField = null;

      if (variants.length > 0) {
        matchedUser = await User.findOne({
          phone: { $in: variants },
          status: { $ne: "deleted" },
        })
          .select("name email phone comp_name address city state zip role status createdAt")
          .lean();
        if (matchedUser) {
          matchField = "phone";
        }
      }

      if (!matchedUser && cleanEmail) {
        matchedUser = await User.findOne({
          email: cleanEmail,
          status: { $ne: "deleted" },
        })
          .select("name email phone comp_name address city state zip role status createdAt")
          .lean();
        if (matchedUser) {
          matchField = "email";
        }
      }

      if (matchedUser) {
        const isSelf = Boolean(providerId && String(matchedUser._id) === String(providerId));
        if (isSelf) {
          return {
            exists: true,
            isSelf: true,
            isNonCustomer: true,
            reason: "self_account",
            matchField,
            customer: null,
          };
        }

        const matchedRole = String(matchedUser.role || "").toLowerCase();
        if (matchedRole === "renter" || matchedRole === "admin") {
          let hasRelationship = false;
          if (providerId) {
            const [hasOrder, hasLead] = await Promise.all([
              Order.exists({ to_id: providerId, user: matchedUser._id }),
              ProviderLead.exists({ provider: providerId, customer: matchedUser._id }),
            ]);
            hasRelationship = Boolean(hasOrder || hasLead);
          }

          if (!hasRelationship) {
            return {
              exists: true,
              isSelf: false,
              isNonCustomer: true,
              reason: "non_customer_account",
              role: matchedRole,
              matchField,
              customer: null,
            };
          }
        }

        let inDirectory = false;
        if (providerId) {
          const [hasOrder, hasLead, hasCrm] = await Promise.all([
            Order.exists({ to_id: providerId, user: matchedUser._id }),
            ProviderLead.exists({ provider: providerId, customer: matchedUser._id }),
            ProviderCustomer.exists({ provider: providerId, customer: matchedUser._id }),
          ]);
          inDirectory = Boolean(hasOrder || hasLead || hasCrm);
        }

        return {
          exists: true,
          isSelf: false,
          isNonCustomer: false,
          inDirectory,
          matchField,
          customer: {
            id: matchedUser._id,
            name: matchedUser.name || matchedUser.comp_name || "Existing Customer",
            email: matchedUser.email || "",
            phone: matchedUser.phone || "",
            comp_name: matchedUser.comp_name || "",
            address: matchedUser.address || "",
            role: matchedUser.role || "rentee",
            memberSince: matchedUser.createdAt,
            inDirectory,
          },
        };
      }

      return {
        exists: false,
        isSelf: false,
        isNonCustomer: false,
        matchField: null,
        customer: null,
      };
    } catch (error) {
      logger.error("checkCustomerExists error", error);
      throw error;
    }
  }

  async createRenterCustomer({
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
    sendNotification = true,
  }) {
    try {
      const cleanName = String(name || "").trim();
      if (!cleanName) {
        throw new BadRequestError("Customer full name is required.");
      }

      const rawPhone = String(phone || "").trim();
      if (!rawPhone) {
        throw new BadRequestError("Customer phone number is required.");
      }

      const normalizedPhone = normalizePhone(rawPhone);
      const variants = phoneLookupVariants(normalizedPhone);

      // Check if phone already registered
      const phoneMatch = await User.findOne({
        phone: { $in: variants },
        status: { $ne: "deleted" },
      });
      if (phoneMatch) {
        if (providerId && String(phoneMatch._id) === String(providerId)) {
          throw new BadRequestError(
            "This phone number belongs to your own operator account. Enter your customer's phone number instead."
          );
        }
        if (["renter", "admin"].includes(String(phoneMatch.role || "").toLowerCase())) {
          throw new BadRequestError(
            `Phone number ${normalizedPhone} is already registered to a service provider or staff account.`
          );
        }
        throw new BadRequestError(
          `An account with phone number ${normalizedPhone} already exists (${phoneMatch.name || "Customer"}).`
        );
      }

      const cleanEmail = String(email || "").trim().toLowerCase();
      if (cleanEmail) {
        const emailMatch = await User.findOne({
          email: cleanEmail,
          status: { $ne: "deleted" },
        });
        if (emailMatch) {
          if (providerId && String(emailMatch._id) === String(providerId)) {
            throw new BadRequestError(
              "This email address belongs to your own operator account. Enter your customer's email address instead."
            );
          }
          if (["renter", "admin"].includes(String(emailMatch.role || "").toLowerCase())) {
            throw new BadRequestError(
              `Email address ${cleanEmail} is already registered to a service provider or staff account.`
            );
          }
          throw new BadRequestError(
            `An account with email ${cleanEmail} already exists (${emailMatch.name || "Customer"}).`
          );
        }
      }

      const provider = await User.findById(providerId).lean();
      const providerTitle = provider?.comp_name || provider?.name || "BINS Dumpster";

      // Create new rentee User
      const newUser = new User({
        name: cleanName,
        email: cleanEmail || undefined,
        phone: normalizedPhone,
        comp_name: String(comp_name || "").trim(),
        address: String(address || "").trim(),
        city: String(city || "").trim(),
        state: String(state || "").trim(),
        zip: String(zip || "").trim(),
        role: "rentee",
        status: "online",
        createdAt: new Date(),
      });

      await newUser.save();

      await ProviderCustomer.findOneAndUpdate(
        { provider: providerId, customer: newUser._id },
        {
          $setOnInsert: {
            provider: providerId,
            customer: newUser._id,
            source: "created",
            notes: String(notes || "").trim(),
          },
        },
        { upsert: true }
      );

      // Notifications
      if (sendNotification) {
        const frontendUrl = process.env.FRONTEND_URL || "http://localhost:3000";
        const loginUrl = `${frontendUrl}/auth`;

        // 1. Direct SMS via Twilio
        if (normalizedPhone) {
          const smsBody = `Hello ${cleanName}, your customer account with ${providerTitle} has been created on BINS Dumpster! Log in to view your orders, schedules, and quotes at: ${loginUrl} using phone ${normalizedPhone}.`;
          sendSMS({
            to: normalizedPhone,
            body: smsBody,
            type: "account_created",
            metadata: { customerId: newUser._id, providerId },
          }).catch((smsErr) => logger.warn("createRenterCustomer SMS notification failed:", smsErr));
        }

        // 2. Email via Nodemailer
        if (cleanEmail) {
          const html = `
            <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 24px; border: 1px solid #e2e8f0; border-radius: 12px; background: #ffffff;">
              <div style="text-align: center; margin-bottom: 24px;">
                <h2 style="color: #047857; margin: 0 0 6px;">Welcome to BINS Dumpster</h2>
                <p style="color: #64748b; font-size: 13px; margin: 0;">Customer Account Created by ${providerTitle}</p>
              </div>
              <p style="font-size: 14px; color: #334155; line-height: 1.6;">Hello <strong>${cleanName}</strong>,</p>
              <p style="font-size: 14px; color: #334155; line-height: 1.6;">
                Your service provider <strong>${providerTitle}</strong> has registered your customer profile on the BINS Dumpster platform. You can now access your rentals, track live delivery dispatches, review quotes, and manage invoices online.
              </p>
              <div style="background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 8px; padding: 16px; margin: 20px 0;">
                <p style="margin: 0 0 8px; font-size: 12px; text-transform: uppercase; letter-spacing: 0.05em; color: #64748b; font-weight: bold;">Login Details:</p>
                <p style="margin: 0 0 4px; font-size: 13px; color: #1e293b;">• Phone Number: <strong>${normalizedPhone}</strong></p>
                ${cleanEmail ? `<p style="margin: 0 0 4px; font-size: 13px; color: #1e293b;">• Email Address: <strong>${cleanEmail}</strong></p>` : ""}
                <p style="margin: 0; font-size: 13px; color: #1e293b;">• Account Type: <strong>Rentee / Client</strong></p>
              </div>
              <div style="text-align: center; margin: 28px 0;">
                <a href="${loginUrl}" style="background: #059669; color: #ffffff; text-decoration: none; padding: 12px 28px; border-radius: 8px; font-weight: 600; font-size: 14px; display: inline-block;">
                  Log In To Customer Portal
                </a>
              </div>
              <p style="font-size: 12px; color: #94a3b8; text-align: center; margin-top: 24px; line-height: 1.5;">
                If you have any questions, you can contact ${providerTitle} directly or reply to this message.
              </p>
            </div>
          `;

          sendAdminEmailToUser(
            cleanEmail,
            `Your BINS Customer Account with ${providerTitle}`,
            true,
            html
          ).catch((mailErr) => logger.warn("createRenterCustomer Email notification failed:", mailErr));
        }
      }

      return {
        id: newUser._id,
        name: newUser.name,
        email: newUser.email,
        phone: newUser.phone,
        comp_name: newUser.comp_name,
        address: newUser.address,
        role: newUser.role,
        status: newUser.status,
        memberSince: newUser.createdAt,
        inDirectory: true,
      };
    } catch (error) {
      logger.error("createRenterCustomer error", error);
      throw error;
    }
  }

  async addRenterCustomer({ providerId, customerId, source = "manual", notes = "" }) {
    try {
      if (!customerId || !mongoose.Types.ObjectId.isValid(customerId)) {
        throw new BadRequestError("Valid customer ID is required.");
      }

      const providerObjectId = new mongoose.Types.ObjectId(providerId);
      const customerObjectId = new mongoose.Types.ObjectId(customerId);
      if (customerObjectId.equals(providerObjectId)) {
        throw new BadRequestError("You cannot add your own operator account as a customer.");
      }

      const customerUser = await User.findById(customerObjectId)
        .select("name comp_name email phone role status profilePicture photoUrl image avatar address createdAt")
        .lean();

      if (!customerUser || customerUser.status === "deleted") {
        throw new NotFoundError("Customer account not found.");
      }

      if (["renter", "admin"].includes(String(customerUser.role || "").toLowerCase())) {
        const [hasOrder, hasLead] = await Promise.all([
          Order.exists({ to_id: providerObjectId, user: customerObjectId }),
          ProviderLead.exists({ provider: providerObjectId, customer: customerObjectId }),
        ]);
        if (!hasOrder && !hasLead) {
          throw new BadRequestError("Operator and staff accounts cannot be added as customers.");
        }
      }

      const allowedSources = ["created", "followup", "lead", "order", "manual"];
      const safeSource = allowedSources.includes(source) ? source : "manual";

      await ProviderCustomer.findOneAndUpdate(
        { provider: providerObjectId, customer: customerObjectId },
        {
          $setOnInsert: {
            provider: providerObjectId,
            customer: customerObjectId,
            source: safeSource,
            notes: String(notes || "").trim(),
          },
        },
        { upsert: true, new: true }
      );

      return {
        id: customerUser._id,
        name: customerUser.name || customerUser.comp_name || "Customer Account",
        email: customerUser.email || "",
        phone: customerUser.phone || "",
        comp_name: customerUser.comp_name || "",
        address: customerUser.address || "",
        inDirectory: true,
      };
    } catch (error) {
      logger.error("addRenterCustomer error", error);
      throw error;
    }
  }
}

export default OrderService;
