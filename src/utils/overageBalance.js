/**
 * Extra weight (overage) balance after a failed collection.
 *
 * Normal flow is unchanged and automatic (utils/overageHold.js): the overage is
 * taken from the hold, anything above it is charged to the hold card and, if
 * that declines, to the customer's other saved cards. Only when all of that
 * fails is the order left with overageStatus "payment_failed" and a balance.
 * This file closes that balance:
 *   - customer "Pay balance": a saved card (on-session) or a new card (Stripe form)
 *   - admin: "Retry charge" (saved cards), "Mark paid" (paid outside), "Waive"
 * Each closes the balance once (lock on overageHold.status), records a
 * Transaction, pays the provider their share where money came in, and tells
 * the customer and admin.
 */
import mongoose from "mongoose";
import Order from "../models/Order.js";
import TransactionModel from "../models/Transaction.js";
import logger from "../config/logger.js";
import { BadRequestError } from "./apiError.js";
import { notifyCommercialParties } from "./commercialNotify.js";
import { stripeClient as stripe } from "./paymentHold.js";
import { chargeSavedCard, chargeOtherSavedCards, payProvider } from "./overageHold.js";
import { addOwedOverage } from "./providerPayout.js";

const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const toCents = (dollars) => Math.round(Number(dollars) * 100);
const money = (n) => `$${Number(n || 0).toFixed(2)}`;
const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);

/** Still owed on the extra weight fee (fee + tax − collected − waived). */
export function overageBalanceOwed(order) {
  const hold = order?.overageHold || {};
  const total = round2(num(order?.overageAmount) + num(order?.overageTax));
  const paid = num(hold.capturedAmount) + num(hold.extraChargeAmount) + num(hold.balancePaidAmount);
  return Math.max(0, round2(total - paid - num(hold.waivedAmount)));
}

async function loadOrder(orderId) {
  if (!mongoose.isValidObjectId(orderId)) throw new BadRequestError("Invalid order id");
  const order = await Order.findById(orderId).populate("user").populate("to_id");
  if (!order) throw new BadRequestError("Order not found.");
  return order;
}

function assertBalanceOpen(order) {
  const owed = overageBalanceOwed(order);
  if (order.overageStatus !== "payment_failed" || order.overageHold?.status !== "payment_failed" || !(owed > 0)) {
    throw new BadRequestError("This order has no unpaid extra weight balance.");
  }
  return owed;
}

async function customerIdFor(order) {
  let customerId = order.user?.cus_id || null;
  for (const pid of [order.overageHold?.paymentId, order.paymentId].filter(Boolean)) {
    try {
      const pi = await stripe.paymentIntents.retrieve(pid);
      const c = typeof pi.customer === "string" ? pi.customer : pi.customer?.id;
      if (c) return c;
    } catch (_) {
      /* try the next one */
    }
  }
  return customerId;
}

/**
 * Close the balance once. `kind`: customer_paid | admin_retry | marked_paid | waived.
 * `paymentIntent` is the Stripe payment that brought the money in (none for
 * marked_paid / waived).
 */
async function closeBalance(order, { kind, amount, paymentIntent = null, actorId = null, note = "" }) {
  const lock = await Order.findOneAndUpdate(
    { _id: order._id, overageStatus: "payment_failed", "overageHold.status": "payment_failed" },
    { $set: { "overageHold.status": "settling" } },
  );
  if (!lock) throw new BadRequestError("This balance was already closed.");

  const hold = order.overageHold;
  const now = new Date();
  try {
    const waived = kind === "waived";
    if (waived) hold.waivedAmount = round2(num(hold.waivedAmount) + amount);
    else hold.balancePaidAmount = round2(num(hold.balancePaidAmount) + amount);
    hold.balancePaymentId = paymentIntent?.id || hold.balancePaymentId || null;
    hold.balanceResolution = kind;
    hold.balanceResolvedAt = now;
    hold.balanceResolvedBy = actorId || null;
    hold.balanceNote = String(note || "").slice(0, 500);
    hold.unpaidAmount = 0;
    hold.status = "settled";
    hold.failureMessage = "";
    order.overageStatus = waived ? "waived" : "collected";
    await order.save();
  } catch (error) {
    await Order.updateOne({ _id: order._id }, { $set: { "overageHold.status": "payment_failed" } }).catch(() => {});
    throw error;
  }

  const customerId = order.user?._id || order.user;
  const label = {
    customer_paid: "paid by the customer",
    admin_retry: "charged to a saved card by BINS APP support",
    marked_paid: "marked as paid by BINS APP support",
    waived: "waived by BINS APP support",
  }[kind];

  if (kind !== "waived") {
    await TransactionModel.create({
      user: customerId,
      order: order._id,
      amount,
      type: "debit",
      stripePaymentIntentId: paymentIntent?.id || null,
      metadata: {
        reason: `Dumpster extra weight balance (${label})`,
        flow: "overage_balance",
        resolution: kind,
        note: note || "",
      },
    }).catch((err) => logger.error("overage balance transaction failed", { orderId: String(order._id), error: err.message }));

    // Provider's share: the overage (not the tax) not yet paid out.
    const overage = num(order.overageAmount);
    const paidBefore = Math.min(num(hold.capturedAmount) + num(hold.extraChargeAmount), overage);
    const share = round2(Math.min(amount, Math.max(0, overage - paidBefore)));
    if (share > 0) {
      const transferId = await payProvider(order, paymentIntent, share);
      if (transferId) {
        order.metadata = {
          ...(order.metadata || {}),
          overagePayoutTransferIds: [...(order.metadata?.overagePayoutTransferIds || []), transferId],
        };
      } else {
        // Kept as owed: admin "Pay provider now" (Payments, On hold) sends it.
        addOwedOverage(order, { amount: share, paymentIntentId: paymentIntent?.id || null, reason: `Extra weight balance ${label}` });
        logger.warn("overage balance: provider payout not sent", { orderId: String(order._id), share });
      }
      order.markModified("metadata");
      await order.save().catch(() => {});
    }
  }

  notifyCommercialParties({
    actorId,
    customer: order.user,
    type: "overage_balance_paid",
    title: kind === "waived" ? "Extra weight balance waived" : "Extra weight balance paid",
    description:
      kind === "waived"
        ? `The unpaid extra weight balance of ${money(amount)} on your dumpster order #${order.orderNumber || ""} was waived. Nothing more is due.`
        : `Thanks — the extra weight balance of ${money(amount)} on your dumpster order #${order.orderNumber || ""} is paid. Nothing more is due.`,
    orderId: String(order._id),
    metadata: { action: "overage_balance_closed", resolution: kind, amount, note: note || "" },
    notifyAdmin: true,
  }).catch((err) => logger.error("overage balance notify failed", err));

  return { success: true, resolution: kind, amount, overageStatus: order.overageStatus };
}

/* ------------------------------ customer ------------------------------ */

async function customerOrder(userId, orderId) {
  const order = await loadOrder(orderId);
  if (String(order.user?._id || order.user) !== String(userId)) throw new BadRequestError("Order not found.");
  return order;
}

/**
 * "Pay balance". With `paymentMethodId` (a saved card) the card is charged now;
 * if the bank wants a confirmation the client secret is returned. Without it a
 * payment is started for the Stripe card form (new card).
 */
export async function startBalancePayment(userId, orderId, { paymentMethodId } = {}) {
  const order = await customerOrder(userId, orderId);
  const owed = assertBalanceOpen(order);
  const customerId = await customerIdFor(order);
  if (!customerId) throw new BadRequestError("No card account found. Please add a card first.");
  const metadata = { orderId: String(order._id), userId: String(userId), flow: "overage_balance", amount: owed.toFixed(2) };

  if (paymentMethodId) {
    let pm;
    try {
      pm = await stripe.paymentMethods.retrieve(paymentMethodId);
    } catch (_) {
      throw new BadRequestError("Card not found.");
    }
    if ((typeof pm.customer === "string" ? pm.customer : pm.customer?.id) !== customerId) {
      throw new BadRequestError("Card not found.");
    }
    let pi;
    try {
      pi = await stripe.paymentIntents.create({
        amount: toCents(owed),
        currency: "usd",
        customer: customerId,
        payment_method: paymentMethodId,
        payment_method_types: ["card"],
        confirm: true,
        description: "BINS APP dumpster extra weight balance",
        metadata,
      });
    } catch (error) {
      throw new BadRequestError(error?.raw?.message || error.message || "The card was declined.");
    }
    if (pi.status === "succeeded") {
      const done = await closeBalance(order, { kind: "customer_paid", amount: owed, paymentIntent: pi, actorId: userId });
      return { paid: true, ...done };
    }
    if (pi.status === "requires_action") {
      return { paid: false, requiresAction: true, clientSecret: pi.client_secret, paymentId: pi.id, amount: owed };
    }
    throw new BadRequestError(`The card was not charged (status: ${pi.status}).`);
  }

  const pi = await stripe.paymentIntents.create({
    amount: toCents(owed),
    currency: "usd",
    customer: customerId,
    payment_method_types: ["card"],
    // Saved for next time, like a card added in Payments → Cards.
    setup_future_usage: "off_session",
    description: "BINS APP dumpster extra weight balance",
    metadata,
  });
  return { paid: false, clientSecret: pi.client_secret, paymentId: pi.id, amount: owed };
}

/** After the Stripe form (or bank confirmation): check the payment and close the balance. */
export async function confirmBalancePayment(userId, orderId, paymentId) {
  const order = await customerOrder(userId, orderId);
  const owed = assertBalanceOpen(order);
  let pi;
  try {
    pi = await stripe.paymentIntents.retrieve(paymentId);
  } catch (_) {
    throw new BadRequestError("Payment not found. Please try again.");
  }
  const meta = pi.metadata || {};
  if (meta.flow !== "overage_balance" || meta.orderId !== String(order._id) || meta.userId !== String(userId)) {
    throw new BadRequestError("This payment can't be used for this order.");
  }
  if (pi.status !== "succeeded") {
    throw new BadRequestError(`The payment did not go through (status: ${pi.status}). Please try again.`);
  }
  if (num(pi.amount_received) < toCents(owed)) {
    throw new BadRequestError("The payment amount is out of date. Please refresh and try again.");
  }
  return closeBalance(order, { kind: "customer_paid", amount: owed, paymentIntent: pi, actorId: userId });
}

/* -------------------------------- admin -------------------------------- */

/** Admin: retry | mark_paid | waive. */
export async function adminBalanceAction(adminId, orderId, { action, note = "" }) {
  const order = await loadOrder(orderId);
  const owed = assertBalanceOpen(order);

  if (action === "retry") {
    const customerId = await customerIdFor(order);
    const holdCard = order.overageHold?.paymentMethodId;
    const minute = Math.floor(Date.now() / 60000);
    let res = { success: false, message: "No saved card" };
    if (customerId && holdCard) {
      res = await chargeSavedCard({
        customerId,
        paymentMethodId: holdCard,
        amount: owed,
        orderId: String(order._id),
        flow: "overage_balance",
        idempotencyKey: `overage-balance-${order._id}-${holdCard}-${minute}`,
      });
    }
    if (!res.success && customerId) {
      res = await chargeOtherSavedCards({
        customerId,
        amount: owed,
        orderId: String(order._id),
        excludePaymentMethodId: holdCard,
        keyPrefix: `overage-balance-${minute}`,
        flow: "overage_balance",
      });
    }
    if (!res.success) {
      await Order.updateOne(
        { _id: order._id },
        { $set: { "overageHold.failureMessage": `Retry by support failed: ${res.message || "card declined"}` } },
      );
      throw new BadRequestError(`No saved card could be charged: ${res.message || "card declined"}.`);
    }
    return closeBalance(order, { kind: "admin_retry", amount: owed, paymentIntent: res.paymentIntent, actorId: adminId, note });
  }

  if (action === "mark_paid") {
    if (!String(note).trim()) throw new BadRequestError("Add a note: how was it paid?");
    return closeBalance(order, { kind: "marked_paid", amount: owed, actorId: adminId, note });
  }

  if (action === "waive") {
    if (!String(note).trim()) throw new BadRequestError("Add a note: why is it waived?");
    return closeBalance(order, { kind: "waived", amount: owed, actorId: adminId, note });
  }

  throw new BadRequestError("Unknown action.");
}
