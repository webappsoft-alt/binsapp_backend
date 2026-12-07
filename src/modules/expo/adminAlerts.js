import User from "../../models/User.js";
import logger from "../../config/logger.js";
import { sendNotification } from "../../utils/notifications.js";
import { io } from "../../socket/socket.js";
import { scheduleSidebarCountsBroadcast } from "../admin/sidebarCounts.js";

/**
 * Tell every admin about an expo event, the same way the rest of the admin
 * panel is notified:
 *  - saved Notification → bell list + unread badge (pushed live over the socket)
 *  - FCM push to the admin's device (if they have a token)
 *  - "admin-noti" socket event → toast popup in an open admin tab
 *  - SMS to the team numbers (Admin SMS alerts, via sendNotification)
 *  - sidebar badge recount (needed for Stripe webhooks, which bypass the
 *    /api write hook)
 *
 * Never throws: an alert must not break a registration or a payment.
 *
 * @param {{ title: string, description: string, path: string, kind: string, refId?: string }} a
 */
export async function notifyExpoAdmins({ title, description, path, kind, refId = "" }) {
  try {
    const admins = await User.find({ $or: [{ type: "admin" }, { role: "admin" }] })
      .select("_id fcmtoken")
      .lean();
    const metadata = { kind, path, refId: String(refId || ""), source: "expo" };
    await Promise.all(
      admins.map(async (admin) => {
        const id = admin._id.toString();
        await sendNotification({
          user: id,
          to_id: id,
          title,
          description,
          type: "admin-noti",
          fcmtoken: admin.fcmtoken || "",
          metadata,
          channelId: "bins_order_alerts",
        }).catch((err) => logger.warn("expo.admin_notification_failed", { message: err?.message }));
        if (io) {
          io.to(`user_${id}`).emit("admin-noti", { success: true, title, message: description, type: "admin-noti", metadata });
        }
      }),
    );
    scheduleSidebarCountsBroadcast();
  } catch (err) {
    logger.warn("expo.admin_alert_failed", { message: err?.message });
  }
}
