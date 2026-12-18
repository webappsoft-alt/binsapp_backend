import Order from "../models/Order.js";
import TransactionModel from "../models/Transaction.js";
import logger from "../config/logger.js";
import { captureHold, computeSplit, stripeClient } from "./paymentHold.js";
import { notifyCommercialParties } from "./commercialNotify.js";

/**
 * Provider payouts for completed orders.
 *
 * Every completion path (socket "update-order-renter", the driver flow in
 * assign_order, and the admin "Pay provider now" button) goes through
 * sendProviderPayout so the rules are the same everywhere:
 *  - wallet orders: the provider was paid into their wallet at accept, no transfer;
 *  - builder-offer orders: paid per load elsewhere;
 *  - company invoice orders: paid when the company's invoice is paid
 *    (or earlier if an admin presses "Pay provider now");
 *  - card orders: transfer the provider's share, tied to the customer's charge
 *    (source_transaction), so it works while that money is still pending at Stripe.
 * A failure is stored on `order.payout`, the admin and the provider are told,
 * and the admin can retry. Each attempt gets its own idempotency key (Stripe
 * repeats a failed answer for 24 h under the same key); double payment is
 * prevented by the retry lock and by looking for an earlier transfer first.
 *
 * Extra weight (overage) shares that could not be transferred are kept in
 * `order.metadata.overagePayoutsOwed` and paid by the same admin retry.
 */

const round2 = (n) => Math.round(Number(n || 0) * 100) / 100;

/** Attempt 0 keeps the old key so a request already in flight stays idempotent. */
export const payoutIdempotencyKey = (orderId, attempt = 0) =>
  attempt > 0 ? `order-payout-${String(orderId)}-a${attempt}` : `order-payout-${String(orderId)}`;

const STRIPE_ACCOUNT_HINT = /capabilit|account|destination|restricted|payouts/i;

/** Store a payout failure on the order and tell the admin and the provider (never throws). */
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
    const orderRef = order?.orderNumber ? `#${order.orderNumber}` : String(orderId);
    await notifyCommercialParties({
      actorId: null,
      type: "payout_failed",
      title: "Provider payout failed",
      description: `Order ${orderRef}: the provider was not paid (${message}). Open Payments → On hold and press "Pay provider now" after the cause is fixed.`,
      orderId: String(orderId),
      notifyAdmin: true,
      metadata: { action: "payout_failed", reason: message },
    });
    const providerId = order?.to_id?._id || order?.to_id;
    if (providerId) {
      const stripeProblem = STRIPE_ACCOUNT_HINT.test(message);
      await notifyCommercialParties({
        actorId: null,
        operator: order?.to_id?._id ? order.to_id : providerId,
        type: "order",
        title: "Payout delayed",
        description: stripeProblem
          ? `Your payout for order ${orderRef} could not be sent to your Stripe account. Open Payments on the website and check your Stripe account. We will send it again once it is fixed.`
          : `Your payout for order ${orderRef} is delayed. Our team has been told and will send it. You don't need to do anything.`,
        orderId: String(orderId),
        notifyAdmin: false,
        metadata: { action: "payout_delayed" },
      });
    }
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

const chargeIdOf = (pi) =>
  typeof pi?.latest_charge === "string" ? pi.latest_charge : pi?.latest_charge?.id || null;

/**
 * Pay the provider their share of a completed order. Updates `order` in memory
 * (the caller saves). On failure nothing is recorded here: the caller saves the
 * order first, then calls recordPayoutFailure with the returned message.
 *
 * Returns { status: "paid" | "already_paid" | "skipped" | "awaiting_invoice" | "failed", message, transferId? }.
 */
export async function sendProviderPayout(order, { allowInvoice = false, transactionMetadata = {}, adminId = null } = {}) {
  if (order.transfer === true) return { status: "already_paid", message: "The provider is already paid for this order." };
  if (order.payment_type === "wallet") {
    return { status: "skipped", message: "Wallet orders are paid to the provider's wallet when the order is accepted." };
  }
  if (order.builderOffer) return { status: "skipped", message: "Builder-offer orders are paid per load." };

  const isInvoice = order.payment_type === "invoice";
  if (isInvoice && !allowInvoice) {
    order.payout = {
      ...(order.payout?.toObject ? order.payout.toObject() : order.payout || {}),
      status: "awaiting_invoice",
      reason: "Paid when the company pays the invoice for this order.",
    };
    return { status: "awaiting_invoice", message: order.payout.reason };
  }
  if (!isInvoice && !order.paymentId) {
    return { status: "failed", message: "No customer payment was found on this order." };
  }

  const accountId = order.to_id?.accountId;
  if (!accountId) return { status: "failed", message: "The provider has no Stripe account connected." };

  try {
    let chargeId = null;
    if (order.paymentId) {
      const cap = await captureHold(order.paymentId);
      if (!cap.success && !cap.alreadyCaptured) {
        return { status: "failed", message: `Customer payment could not be captured: ${cap.message || "unknown"}` };
      }
      chargeId = chargeIdOf(cap.paymentIntent);
    }

    const { amount, privacyAmount } = computeSplit(order.price, {
      driveaway: order.driveaway,
      cancelation: order.cancelation,
    });
    if (!(amount > 0)) return { status: "failed", message: "Payout amount is 0." };

    let transfer = await findExistingPayoutTransfer(order._id, accountId);
    if (!transfer) {
      const attempt = Number(order.payout?.attempts || 0);
      transfer = await stripeClient.transfers.create(
        {
          amount: Math.round(Number(amount) * 100),
          currency: "usd",
          destination: accountId,
          transfer_group: order._id.toString(),
          ...(chargeId ? { source_transaction: chargeId } : {}),
          metadata: { orderId: order._id.toString(), flow: "order_payout" },
        },
        { idempotencyKey: payoutIdempotencyKey(order._id, attempt) },
      );
      await TransactionModel.create({
        user: order.to_id._id,
        order: order._id,
        amount,
        stripePaymentIntentId: order.paymentId || null,
        type: "credit",
        metadata: {
          reason: "Payment for order",
          orderId: order._id,
          service_type: order.service_type,
          price: order.price,
          privacyAmount,
          amount,
          ...(adminId ? { retriedBy: String(adminId) } : {}),
          ...transactionMetadata,
        },
      });
    }
    markPayoutPaid(order, transfer.id);
    return { status: "paid", message: "Provider paid.", transferId: transfer.id, amount };
  } catch (err) {
    return { status: "failed", message: err?.message || "Stripe transfer failed" };
  }
}

/** Extra weight shares still owed to the provider (failed transfers). */
export function owedOverage(order) {
  const list = order?.metadata?.overagePayoutsOwed;
  return Array.isArray(list) ? list.filter((x) => Number(x?.amount) > 0) : [];
}

/** Add an unpaid extra weight share to the order (caller saves). */
export function addOwedOverage(orderDoc, { amount, paymentIntentId = null, reason = "" }) {
  const list = owedOverage(orderDoc);
  list.push({ amount: round2(amount), paymentIntentId, reason: String(reason || "").slice(0, 200), at: new Date() });
  orderDoc.metadata = { ...(orderDoc.metadata || {}), overagePayoutsOwed: list };
  orderDoc.markModified?.("metadata");
}

/** Try to pay every owed extra weight share. Returns { paid, failed: [{amount, message}] }. */
async function payOwedOverage(order) {
  const accountId = order.to_id?.accountId;
  const owed = owedOverage(order);
  const stillOwed = [];
  const failed = [];
  let paid = 0;
  const transferIds = [...(order.metadata?.overagePayoutTransferIds || [])];
  const attempt = Number(order.payout?.attempts || 0);
  for (const [i, item] of owed.entries()) {
    if (!accountId) {
      stillOwed.push(item);
      failed.push({ amount: item.amount, message: "The provider has no Stripe account connected." });
      continue;
    }
    try {
      let chargeId = null;
      if (item.paymentIntentId) {
        chargeId = chargeIdOf(await stripeClient.paymentIntents.retrieve(item.paymentIntentId));
      }
      const transfer = await stripeClient.transfers.create(
        {
          amount: Math.round(Number(item.amount) * 100),
          currency: "usd",
          destination: accountId,
          transfer_group: order._id.toString(),
          ...(chargeId ? { source_transaction: chargeId } : {}),
          metadata: { orderId: order._id.toString(), flow: "overage_payout", retry: "true" },
        },
        { idempotencyKey: `overage-payout-${order._id}-${i}-a${attempt}` },
      );
      await TransactionModel.create({
        user: order.to_id._id,
        order: order._id,
        amount: item.amount,
        type: "credit",
        stripePaymentIntentId: item.paymentIntentId || null,
        metadata: { reason: "Dumpster overage (disposal tonnage) payout", flow: "overage_payout", transferId: transfer.id },
      });
      transferIds.push(transfer.id);
      paid = round2(paid + Number(item.amount));
    } catch (err) {
      stillOwed.push(item);
      failed.push({ amount: item.amount, message: err?.message || "Stripe transfer failed" });
    }
  }
  order.metadata = { ...(order.metadata || {}), overagePayoutsOwed: stillOwed, overagePayoutTransferIds: transferIds };
  order.markModified?.("metadata");
  return { paid, failed };
}

const needsPayoutQuery = {
  $or: [{ transfer: { $ne: true } }, { "metadata.overagePayoutsOwed.0": { $exists: true } }],
};

/**
 * Admin "Pay provider now" (also used when a company invoice is paid):
 * pays the main share if it is unpaid, then any owed extra weight shares.
 * Returns { success, message, transferId? }.
 */
export async function retryProviderPayout(orderId, adminId = null) {
  // Claim the order so two clicks / two servers can't run the retry together.
  const claimed = await Order.findOneAndUpdate(
    { _id: orderId, status: "completed", "payout.status": { $ne: "retrying" }, ...needsPayoutQuery },
    { $set: { "payout.status": "retrying", "payout.lastAttemptAt": new Date() } },
    { new: true },
  ).populate("to_id");

  if (!claimed) {
    const existing = await Order.findById(orderId).select("status transfer payout metadata").lean();
    if (!existing) return { success: false, message: "Order not found." };
    if (existing.status !== "completed") return { success: false, message: "Only completed orders can be paid out." };
    if (existing.payout?.status === "retrying") return { success: false, message: "A payout is already running for this order." };
    return { success: false, message: "The provider is already paid for this order." };
  }
  const messages = [];
  let failure = null;
  let transferId = null;

  if (claimed.transfer !== true) {
    const res = await sendProviderPayout(claimed, { allowInvoice: true, adminId });
    if (res.status === "paid" || res.status === "already_paid") {
      transferId = res.transferId || claimed.transferId;
      messages.push(res.status === "paid" ? `Provider paid $${round2(res.amount).toFixed(2)}.` : res.message);
    } else {
      failure = res.message;
    }
  }

  if (!failure && owedOverage(claimed).length) {
    const ov = await payOwedOverage(claimed);
    if (ov.paid > 0) messages.push(`Extra weight share paid $${ov.paid.toFixed(2)}.`);
    if (ov.failed.length) failure = `Extra weight share not paid: ${ov.failed[0].message}`;
  }

  if (failure) {
    claimed.set("payout.status", "failed");
    await claimed.save();
    await recordPayoutFailure(claimed, failure);
    return { success: false, message: [...messages, failure].join(" ") };
  }

  // Release the lock: everything owed is paid now.
  claimed.set("payout.status", "paid");
  claimed.set("payout.reason", "");
  if (!claimed.payout?.paidAt) claimed.set("payout.paidAt", new Date());
  await claimed.save();
  logger.info("provider_payout.retry_paid", { orderId: String(claimed._id), transferId, adminId: adminId ? String(adminId) : null });
  return { success: true, message: messages.join(" ") || "Provider paid.", transferId };
}

/** Completed orders whose provider payout failed or never ran, or with an owed extra weight share. */
export async function listUnpaidProviderOrders({ limit = 100 } = {}) {
  return Order.find({
    status: "completed",
    builderOffer: null,
    $or: [
      {
        transfer: { $ne: true },
        payment_type: { $nin: ["wallet", "invoice"] },
        paymentId: { $nin: [null, ""] },
      },
      { "metadata.overagePayoutsOwed.0": { $exists: true } },
    ],
  })
    .select("orderNumber price service_type to_id user payout createdAt updatedAt paymentId payment_type metadata.overagePayoutsOwed")
    .populate("to_id", "name email phone accountId")
    .sort({ updatedAt: -1 })
    .limit(Math.min(500, Number(limit) || 100))
    .lean();
}
