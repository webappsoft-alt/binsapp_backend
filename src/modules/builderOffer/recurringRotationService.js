import Order from "../../models/Order.js";
import User from "../../models/User.js";
import RecurringRotationResponse from "../../models/RecurringRotationResponse.js";
import { BadRequestError, NotFoundError } from "../../utils/apiError.js";
import { sendNotification } from "../../utils/notifications.js";
import logger from "../../config/logger.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const RESPONSE_WINDOWS = [
  { key: "day", ms: DAY_MS, label: "24-hour" },
  { key: "hour", ms: 60 * 60 * 1000, label: "1-hour" },
  { key: "halfHour", ms: 30 * 60 * 1000, label: "30-minute" },
];

export function getNextRotation(order) {
  const metadata = order?.metadata || {};
  const sequence = Math.max(
    1,
    Number(order?.loadSequenceNumber || metadata.loadSequenceNumber) || 1,
  );
  const cadenceDays = Number(metadata.exchangeEveryDays || order?.builderOffer?.exchangeEveryDays);
  const scheduledAt = metadata.nextExchangeAt
    ? new Date(metadata.nextExchangeAt)
    : null;
  const configuredLoadLimit = Number(
    metadata.estimatedLoads ||
      order?.builderOffer?.estimatedLoads ||
      (Number(order?.estimatedLoads) > sequence ? order.estimatedLoads : 0),
  );
  const maxLoads =
    Number.isFinite(configuredLoadLimit) && configuredLoadLimit > 0
      ? configuredLoadLimit
      : null;

  if (
    order?.status !== "accepted" ||
    !order?.company ||
    metadata.exchangeMode !== "automatic" ||
    order?.builderOffer?.rotationsPaused ||
    !Number.isFinite(cadenceDays) ||
    cadenceDays < 1 ||
    !scheduledAt ||
    Number.isNaN(scheduledAt.getTime()) ||
    (maxLoads && sequence >= maxLoads)
  ) {
    return null;
  }

  return {
    loadNumber: sequence + 1,
    scheduledAt,
  };
}

async function ensureRotationResponse(order, rotation) {
  return RecurringRotationResponse.findOneAndUpdate(
    { order: order._id, loadNumber: rotation.loadNumber },
    {
      $setOnInsert: {
        order: order._id,
        provider: order.to_id?._id || order.to_id,
        customer: order.user?._id || order.user,
        loadNumber: rotation.loadNumber,
        scheduledAt: rotation.scheduledAt,
      },
    },
    { upsert: true, new: true, setDefaultsOnInsert: true },
  );
}

async function sendProviderReminder(order, rotation, window) {
  const provider = order.to_id;
  const providerId = provider?._id || provider;
  if (!providerId) return;

  await sendNotification({
    user: providerId,
    to_id: providerId,
    type: "order",
    order: order._id,
    title: `Recurring rotation: ${window.label} reminder`,
    description: `Load #${rotation.loadNumber} is scheduled for ${rotation.scheduledAt.toLocaleString()}. Please accept or reject it in your provider calendar.`,
    fcmtoken: provider?.fcmtoken || "",
    metadata: {
      action: "recurring_rotation_response",
      orderId: String(order._id),
      loadNumber: String(rotation.loadNumber),
      scheduledAt: rotation.scheduledAt.toISOString(),
      href: "/renter/calendar?view=recurring",
    },
  });
}

async function notifyAttention(order, rotation, reason) {
  const existing = await RecurringRotationResponse.findOne({
    order: order._id,
    loadNumber: rotation.loadNumber,
  });
  if (!existing || existing.attentionNotifiedAt) return;

  const claimed = await RecurringRotationResponse.findOneAndUpdate(
    {
      _id: existing._id,
      attentionNotifiedAt: null,
      status: { $in: ["rejected", "needs_attention"] },
    },
    { $set: { attentionNotifiedAt: new Date() } },
    { new: true },
  );
  if (!claimed) return;

  const customer = order.user;
  const customerId = customer?._id || customer;
  const recipients = [];
  if (customerId) recipients.push(String(customerId));

  const admins = await User.find({ role: "admin", status: "active" })
    .select("_id fcmtoken")
    .lean();
  for (const admin of admins) {
    recipients.push(String(admin._id));
  }

  await Promise.all(
    [...new Set(recipients)].map(async (recipientId) => {
      const account =
        String(customer?._id || customer) === recipientId
          ? customer
          : admins.find((item) => String(item._id) === recipientId);
      try {
        await sendNotification({
          user: recipientId,
          to_id: recipientId,
          type: "order",
          order: order._id,
          title: "Recurring rotation needs attention",
          description: `Provider ${reason} for recurring load #${rotation.loadNumber}, scheduled ${rotation.scheduledAt.toLocaleString()}. The automatic swap is on hold.`,
          fcmtoken: account?.fcmtoken || "",
          metadata: {
            action: "recurring_rotation_attention",
            orderId: String(order._id),
            loadNumber: String(rotation.loadNumber),
            scheduledAt: rotation.scheduledAt.toISOString(),
          },
        });
      } catch (error) {
        logger.error("recurring_rotation.alert_failed", {
          orderId: String(order._id),
          recipientId,
          message: error?.message,
        });
      }
    }),
  );
}

export async function flagRotationNeedsAttention(order, rotation, reason) {
  const response = await ensureRotationResponse(order, rotation);
  if (response.status === "accepted" || response.status === "completed") return;
  await RecurringRotationResponse.updateOne(
    { _id: response._id, status: { $in: ["pending", "needs_attention"] } },
    { $set: { status: "needs_attention" } },
  );
  await notifyAttention(order, rotation, reason);
}

export async function respondToRecurringRotation({
  orderId,
  loadNumber,
  providerId,
  status,
}) {
  if (!["accepted", "rejected"].includes(status)) {
    throw new BadRequestError("Response must be accepted or rejected.");
  }

  const order = await Order.findOne({
    _id: orderId,
    to_id: providerId,
    status: "accepted",
    company: { $ne: null },
    service_type: { $in: ["Dumbster", "Dumpster"] },
    "metadata.exchangeMode": "automatic",
  })
    .populate("to_id", "fcmtoken")
    .populate("user", "_id fcmtoken")
    .populate("builderOffer", "exchangeEveryDays estimatedLoads rotationsPaused")
    .lean();
  if (!order) throw new NotFoundError("Recurring order not found.");

  const rotation = getNextRotation(order);
  if (!rotation || rotation.loadNumber !== Number(loadNumber)) {
    throw new BadRequestError("This recurring rotation is no longer available for response.");
  }
  if (rotation.scheduledAt <= new Date() && status !== "accepted") {
    throw new BadRequestError("A late response can only confirm a rotation that is on hold.");
  }

  const response = await ensureRotationResponse(order, rotation);
  if (response.status === "completed") {
    throw new BadRequestError("This recurring rotation has already been processed.");
  }
  if (response.status === "accepted" && status === "rejected") {
    throw new BadRequestError("This recurring rotation has already been confirmed.");
  }

  response.status = status;
  response.respondedAt = new Date();
  response.respondedBy = providerId;
  await response.save();

  if (status === "rejected") {
    await notifyAttention(order, rotation, "rejected");
  }

  return response.toObject();
}

export async function runRecurringRotationReminderScan() {
  const now = new Date();
  const orders = await Order.find({
    status: "accepted",
    to_id: { $ne: null },
    company: { $ne: null },
    service_type: { $in: ["Dumbster", "Dumpster"] },
    "metadata.exchangeMode": "automatic",
    "metadata.nextExchangeAt": { $lte: new Date(now.getTime() + DAY_MS) },
  })
    .populate("to_id", "_id fcmtoken")
    .populate("user", "_id fcmtoken")
    .populate("builderOffer", "exchangeEveryDays estimatedLoads rotationsPaused")
    .select("_id to_id user company status service_type metadata loadSequenceNumber estimatedLoads builderOffer")
    .limit(250)
    .lean();

  let reminders = 0;
  let attention = 0;

  for (const order of orders) {
    const rotation = getNextRotation(order);
    if (!rotation) continue;

    try {
      const response = await ensureRotationResponse(order, rotation);
      if (response.status !== "pending") continue;

      const remaining = rotation.scheduledAt.getTime() - now.getTime();
      const window = RESPONSE_WINDOWS.find(
        (item, index) =>
          remaining <= item.ms &&
          (index === RESPONSE_WINDOWS.length - 1 ||
            remaining > RESPONSE_WINDOWS[index + 1].ms),
      );

      if (window) {
        const claimed = await RecurringRotationResponse.findOneAndUpdate(
          {
            _id: response._id,
            status: "pending",
            [`remindersSent.${window.key}`]: false,
          },
          { $set: { [`remindersSent.${window.key}`]: true } },
          { new: true },
        );
        if (claimed) {
          try {
            await sendProviderReminder(order, rotation, window);
            reminders += 1;
          } catch (error) {
            await RecurringRotationResponse.updateOne(
              { _id: response._id, status: "pending" },
              { $set: { [`remindersSent.${window.key}`]: false } },
            );
            throw error;
          }
        }
      }

      if (remaining <= 30 * 60 * 1000) {
        await flagRotationNeedsAttention(order, rotation, "did not respond");
        attention += 1;
      }
    } catch (error) {
      logger.error("recurring_rotation.reminder_failed", {
        orderId: String(order._id),
        loadNumber: rotation.loadNumber,
        message: error?.message,
      });
    }
  }

  return { scanned: orders.length, reminders, attention };
}
