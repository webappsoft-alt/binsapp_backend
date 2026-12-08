import Order from "../models/Order.js";
import TransactionModel from "../models/Transaction.js";
import logger from "../config/logger.js";
import { captureHold, computeSplit, stripeClient } from "./paymentHold.js";
import { notifyCommercialParties } from "./commercialNotify.js";

/**
 * Provider payouts for completed card orders.
 *
 * Before this, a failed transfer (no Stripe account connected, capture failed,
 * Stripe error) only set `order.transfer = false`: the job showed as completed,
 * nobody was told, and there was no way to pay the provider later.
 * Now every failure is stored on `order.payout`, the admin is alerted, and an
 * admin can retry. Transfers use one idempotency key per order and we look for
 * an existing transfer first, so a retry can't pay the provider twice.
 */

export const payoutIdempotencyKey = (orderId) => `order-payout-${String(orderId)}`;

/** Store a payout failure on the order and alert the admin (never throws). */
export async function recordPayoutFailure(order, reason) {
  const orderId = order?._id || order;
  const message = String(reason || "Unknown error").slice(0, 300);
  try {
    await Order.updateOne(
      { _id: orderId },
      {
        $set: {
          "payout.status": "failed",
          "payout.reason": message,
          "payout.lastAttemptAt": new Date(),
        },
        $inc: { "payout.attempts": 1 },
      },
    );
    logger.error("provider_payout.failed", { orderId: String(orderId), reason: message });
    await notifyCommercialParties({
      actorId: null,
      type: "payout_failed",
      title: "Provider payout failed",
      description: `Order ${order?.orderNumber || String(orderId)}: the provider was not paid (${message}). Open the order and retry the payout.`,
      orderId: String(orderId),
      notifyAdmin: true,
      metadata: { action: "payout_failed", reason: message },
    });
  } catch (err) {
    logger.error("provider_payout.record_failure_failed", {
      orderId: String(orderId),
      error: err?.message,
    });
  }
}

/** Mark a successful payout on the order document fields (caller saves). */
export function markPayoutPaid(orderDoc, transferId) {
  orderDoc.transfer = true;
  orderDoc.transferId = transferId;
  orderDoc.payout = {
    ...(orderDoc.payout?.toObject ? orderDoc.payout.toObject() : orderDoc.payout || {}),
    status: "paid",
    reason: "",
    paidAt: new Date(),
  };
}

/** An earlier main payout transfer for this order to this account, if any. */
async function findExistingPayoutTransfer(orderId, accountId) {
  const list = await stripeClient.transfers.list({
    transfer_group: String(orderId),
    limit: 20,
  });
  return (list.data || []).find(
    (t) =>
      t.destination === accountId &&
      t.metadata?.flow !== "overage_payout" &&
      !t.reversed,
  );
}

/**
 * Admin retry: pay the provider for a completed card order that wasn't paid.
 * Returns { success, message, transferId? }.
 */
export async function retryProviderPayout(orderId, adminId = null) {
  // Claim the order so two clicks / two servers can't run the retry together.
  const claimed = await Order.findOneAndUpdate(
    {
      _id: orderId,
      status: "completed",
      transfer: { $ne: true },
      "payout.status": { $ne: "retrying" },
    },
    { $set: { "payout.status": "retrying", "payout.lastAttemptAt": new Date() } },
    { new: true },
  ).populate("to_id");

  if (!claimed) {
    const existing = await Order.findById(orderId).select("status transfer payout").lean();
    if (!existing) return { success: false, message: "Order not found." };
    if (existing.transfer === true) return { success: false, message: "The provider is already paid for this order." };
    if (existing.status !== "completed") return { success: false, message: "Only completed orders can be paid out." };
    return { success: false, message: "A payout retry is already running for this order." };
  }

  const fail = async (message) => {
    await recordPayoutFailure(claimed, message);
    return { success: false, message };
  };

  try {
    if (claimed.payment_type === "wallet") {
      return await fail("Wallet orders are paid to the provider's wallet, not by transfer.");
    }
    if (claimed.builderOffer) {
      return await fail("Builder-offer orders are paid per load, not here.");
    }
    const accountId = claimed.to_id?.accountId;
    if (!accountId) {
      return await fail("The provider has no Stripe account connected.");
    }

    if (claimed.paymentId) {
      const cap = await captureHold(claimed.paymentId);
      if (!cap.success && !cap.alreadyCaptured) {
        return await fail(`Customer payment could not be captured: ${cap.message || "unknown"}`);
      }
    }

    const { amount, privacyAmount } = computeSplit(claimed.price, {
      driveaway: claimed.driveaway,
      cancelation: claimed.cancelation,
    });
    if (!(amount > 0)) {
      return await fail("Payout amount is 0.");
    }

    let transfer = await findExistingPayoutTransfer(claimed._id, accountId);
    if (!transfer) {
      transfer = await stripeClient.transfers.create(
        {
          amount: Math.round(Number(amount) * 100),
          currency: "usd",
          destination: accountId,
          transfer_group: claimed._id.toString(),
          metadata: { orderId: claimed._id.toString(), flow: "order_payout" },
        },
        { idempotencyKey: payoutIdempotencyKey(claimed._id) },
      );
      await TransactionModel.create({
        user: claimed.to_id._id,
        order: claimed._id,
        amount,
        stripePaymentIntentId: claimed.paymentId || null,
        type: "credit",
        metadata: {
          reason: "Payment for order (admin payout retry)",
          orderId: claimed._id,
          service_type: claimed.service_type,
          price: claimed.price,
          privacyAmount,
          amount,
          retriedBy: adminId ? String(adminId) : null,
        },
      });
    }

    markPayoutPaid(claimed, transfer.id);
    await claimed.save();
    logger.info("provider_payout.retry_paid", {
      orderId: String(claimed._id),
      transferId: transfer.id,
      adminId: adminId ? String(adminId) : null,
    });
    return { success: true, message: "Provider paid.", transferId: transfer.id };
  } catch (err) {
    return await fail(err?.message || "Stripe transfer failed");
  }
}

/** Completed card orders whose provider payout failed or never ran. */
export async function listUnpaidProviderOrders({ limit = 100 } = {}) {
  return Order.find({
    status: "completed",
    transfer: { $ne: true },
    payment_type: { $ne: "wallet" },
    builderOffer: null,
    paymentId: { $nin: [null, ""] },
  })
    .select("orderNumber price service_type to_id user payout createdAt updatedAt paymentId")
    .populate("to_id", "name email phone accountId")
    .sort({ updatedAt: -1 })
    .limit(Math.min(500, Number(limit) || 100))
    .lean();
}
