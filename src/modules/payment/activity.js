/**
 * Customer payment activity (Payments page → "Payment activity").
 *
 * The Transaction ledger only has rows for some money moves: a released card
 * hold gets a row only if a booking debit row existed, and the dumpster
 * overage hold never gets one. So this list is built from the customer's
 * orders (their card hold, charge, release, refund and overage hold, each with
 * the reason) plus the ledger rows that have no order behind them (wallet
 * top-ups and the like) and order extensions.
 *
 * Entry: { id, date, kind, direction, amount, title, reason, status, method,
 *          orderId, orderNumber, serviceType }
 *   direction: "out" (money taken), "in" (money back / added), "hold" (held, not taken)
 */
import mongoose from "mongoose";
import Order from "../../models/Order.js";
import User from "../../models/User.js";
import TransactionModel from "../../models/Transaction.js";
import { NotFoundError } from "../../utils/apiError.js";

const ACTIVE = new Set(["accepted", "active", "dispatched", "en_route", "arrived"]);
const SERVICE_LABEL = {
  Dumbster: "Dumpster",
  "Porta Potty": "Porta Potty",
  "Junk Removal": "Junk Removal",
  "Tree Removal": "Tree Removal",
};

const num = (v) => {
  const n = Number(v);
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : 0;
};
const firstDate = (...vals) => {
  for (const v of vals) {
    if (!v) continue;
    const d = new Date(v);
    if (!Number.isNaN(d.getTime())) return d;
  }
  return null;
};
const orderNo = (o) => o.orderNumber || String(o._id).slice(-6).toUpperCase();

function releaseReason(o) {
  const m = o.metadata || {};
  if (m.cancelledBy === "customer") return "You cancelled the order before a provider accepted it.";
  if (m.searchExpired) return "No provider accepted the order in time, so the search ended.";
  if (m.holdReleasedBy === "stripe") return "The bank authorization ended (released by Stripe).";
  if (m.cancelledBy === "admin") return "The order was cancelled by BINS APP support.";
  if (m.cancelledBy) return `The order was cancelled (${m.cancelledBy}).`;
  return "The order was cancelled before the card was charged.";
}

function overageReason(o, hold) {
  if (o.status === "cancelled") return "The order was cancelled, so the extra weight hold was released.";
  if (hold.completionMode === "no_overage") return "The provider finished the job with no extra weight.";
  if (hold.status === "expired") return "The bank authorization ended before the job was finished.";
  return "No extra weight was charged.";
}

function overageChargeReason(o, hold) {
  const w = num(o.actualWeight), inc = num(o.includedTons), t = num(o.overageTons), rate = num(o.overagePerTon);
  const parts = [];
  if (w && inc) parts.push(`scale weight ${w} t, ${inc} t included`);
  if (t) parts.push(`${t} t extra${rate ? ` at $${rate}/t` : ""}`);
  let s = parts.length ? `Dumpster was over its weight limit: ${parts.join(", ")}.` : "Dumpster was over its weight limit.";
  if (num(hold.amount) > 0 && num(hold.capturedAmount) > 0) s += ` Taken from the $${num(hold.amount).toFixed(2)} extra weight hold.`;
  if (num(hold.extraChargeAmount) > 0) s += ` $${num(hold.extraChargeAmount).toFixed(2)} more was charged to the card.`;
  if (num(o.overageTax) > 0) s += ` Includes $${num(o.overageTax).toFixed(2)} sales tax.`;
  return s + " Added to the order and on a separate invoice.";
}

export function entriesForOrder(o) {
  const out = [];
  const m = o.metadata || {};
  const base = {
    orderId: String(o._id),
    orderNumber: orderNo(o),
    serviceType: SERVICE_LABEL[o.service_type] || o.service_type || "Order",
  };
  const price = num(o.price ?? o.total_price);
  const isWallet = o.payment_type === "wallet";
  const isInvoice = o.payment_type === "invoice";
  const method = isWallet ? "wallet" : isInvoice ? "invoice" : "card";
  const holdState = String(m.paymentHoldStatus || "").toLowerCase();
  const reversal = String(m.paymentReversal || "").toLowerCase();
  const placedAt = firstDate(o.createdAt);
  const endedAt = firstDate(m.cancelledAt, m.searchExpiredAt, o.updatedAt, o.createdAt);
  const charged =
    holdState === "captured" || holdState === "wallet_settled" || ACTIVE.has(o.status) || o.status === "completed";

  if (!isInvoice && price > 0 && (o.paymentId || isWallet)) {
    if (isWallet) {
      if (charged) {
        out.push({ ...base, id: `${o._id}:charge`, date: firstDate(m.acceptedAt, m.matchedAt, o.createdAt), kind: "charge", direction: "out", amount: price, title: "Paid from wallet", reason: "Taken from your wallet when a provider accepted.", status: "charged", method });
      } else if (o.status === "pending") {
        out.push({ ...base, id: `${o._id}:pending`, date: placedAt, kind: "hold", direction: "hold", amount: price, title: "Waiting for a provider", reason: "Your wallet is charged only when a provider accepts.", status: "on_hold", method });
      }
    } else {
      // 1. Card hold placed at booking.
      const holdOpen = o.status === "pending" && !["cancelled", "failed"].includes(holdState);
      out.push({
        ...base,
        id: `${o._id}:hold`,
        date: placedAt,
        kind: "hold",
        direction: "hold",
        amount: price,
        title: "Card hold placed",
        reason: holdOpen
          ? "Held on your card while we find a provider. Not charged yet."
          : "Held on your card when you booked.",
        status: holdOpen ? "on_hold" : "closed",
        method,
      });
      if (charged) {
        out.push({ ...base, id: `${o._id}:charge`, date: firstDate(m.acceptedAt, m.matchedAt, m.capturedAt, o.overageHold?.authorizedAt, o.updatedAt, o.createdAt), kind: "charge", direction: "out", amount: price, title: "Card charged", reason: "A provider accepted, so the hold was charged.", status: "charged", method });
      } else if (o.status === "cancelled" && reversal !== "refunded") {
        // 2. Released (never charged).
        const failed = reversal === "reversal_failed";
        out.push({
          ...base,
          id: `${o._id}:release`,
          date: endedAt,
          kind: "release",
          direction: "in",
          amount: price,
          title: failed ? "Hold release failed" : "Hold released",
          reason: failed
            ? "We could not release the hold automatically. Support has been alerted."
            : `${releaseReason(o)} The card was not charged.`,
          status: failed ? "failed" : "released",
          method,
        });
      } else if (holdState === "failed") {
        out.push({ ...base, id: `${o._id}:failed`, date: endedAt, kind: "release", direction: "in", amount: price, title: "Card payment failed", reason: "The card could not be authorized, so nothing was charged.", status: "failed", method });
      }
    }

    // 3. Refund after a charge.
    if (o.status === "cancelled" && (reversal === "refunded" || (o.refunded && charged))) {
      out.push({ ...base, id: `${o._id}:refund`, date: endedAt, kind: "refund", direction: "in", amount: price, title: "Refunded", reason: `${releaseReason(o).replace(" before the card was charged", "")} The payment was refunded to your ${isWallet ? "wallet" : "card"}.`, status: "refunded", method });
    }
  }

  // 4. Dumpster overage (extra weight) hold.
  const hold = o.overageHold;
  if (hold && num(hold.amount) > 0) {
    const open = hold.status === "active" || hold.status === "settling";
    out.push({
      ...base,
      id: `${o._id}:overage-hold`,
      date: firstDate(hold.authorizedAt, o.updatedAt),
      kind: "overage_hold",
      direction: "hold",
      amount: num(hold.amount),
      title: "Extra weight hold placed",
      reason: open
        ? "Held on your card in case the dumpster is over its weight limit. Charged only for extra weight."
        : "Held on your card for possible extra weight.",
      status: open ? "on_hold" : "closed",
      method: "card",
    });
    const captured = num(hold.capturedAmount) + num(hold.extraChargeAmount);
    const settledOn = firstDate(hold.settledAt, hold.releasedAt, o.updatedAt);
    if (captured > 0) {
      out.push({ ...base, id: `${o._id}:overage-charge`, date: settledOn, kind: "overage_charge", direction: "out", amount: captured, title: "Extra weight charged", reason: overageChargeReason(o, hold), invoiceType: "overage", status: "charged", method: "card" });
    }
    // Part (or all) of the extra weight charge could not be collected.
    const owed = Math.round((num(o.overageAmount) + num(o.overageTax) - captured) * 100) / 100;
    const balanceClosed = Boolean(hold.balanceResolution);
    if ((hold.status === "payment_failed" || balanceClosed) && owed > 0) {
      out.push({
        ...base,
        id: `${o._id}:overage-unpaid`,
        date: settledOn,
        kind: "overage_charge",
        direction: "out",
        amount: owed,
        title: balanceClosed ? "Extra weight payment failed (closed later)" : "Extra weight payment failed",
        reason: balanceClosed
          ? `We could not charge $${owed.toFixed(2)} of the extra weight fee when the job was completed. See the entry below for how it was closed.`
          : `We could not charge $${owed.toFixed(2)} of the extra weight fee to your card${captured > 0 ? ` (the other $${captured.toFixed(2)} was taken from the hold)` : ""}. Use "Pay balance" on the order to pay it with another card.`,
        invoiceType: "overage",
        status: balanceClosed ? "closed" : "failed",
        method: "card",
      });
    }
    const balanceDate = firstDate(hold.balanceResolvedAt, settledOn);
    if (num(hold.balancePaidAmount) > 0) {
      const how = {
        customer_paid: "You paid the unpaid extra weight balance.",
        admin_retry: "BINS APP support charged the unpaid extra weight balance to your saved card.",
        marked_paid: "BINS APP support recorded the unpaid extra weight balance as paid.",
      }[hold.balanceResolution] || "The unpaid extra weight balance was paid.";
      out.push({ ...base, id: `${o._id}:overage-balance`, date: balanceDate, kind: "overage_charge", direction: "out", amount: num(hold.balancePaidAmount), title: "Extra weight balance paid", reason: `${how} Nothing more is due.`, invoiceType: "overage", status: "charged", method: hold.balanceResolution === "marked_paid" ? "other" : "card" });
    }
    if (num(hold.waivedAmount) > 0) {
      out.push({ ...base, id: `${o._id}:overage-waived`, date: balanceDate, kind: "overage_charge", direction: "in", amount: num(hold.waivedAmount), title: "Extra weight balance waived", reason: "BINS APP support waived the unpaid extra weight balance. Nothing more is due.", invoiceType: "overage", status: "waived", method: "card" });
    }
    const releasedPart = Math.max(0, num(hold.amount) - num(hold.capturedAmount));
    if (["released", "settled", "expired"].includes(hold.status) && releasedPart > 0) {
      out.push({
        ...base,
        id: `${o._id}:overage-release`,
        date: firstDate(hold.releasedAt, hold.settledAt, o.updatedAt),
        kind: "overage_release",
        direction: "in",
        amount: releasedPart,
        title: captured > 0 ? "Unused extra weight hold released" : "Extra weight hold released",
        reason: captured > 0 ? "The part of the hold not needed for extra weight was released." : overageReason(o, hold),
        status: "released",
        method: "card",
      });
    }
  }
  return out;
}

function entryFromTxn(t) {
  const m = t.metadata || {};
  const isCredit = t.type === "credit";
  const topUp = Boolean(t.walletTopUp) || m.flow === "wallet_topup" || m.type === "topup";
  const ext = m.flow === "order_extension";
  return {
    id: `txn:${t._id}`,
    date: t.createdAt,
    kind: topUp ? "topup" : ext ? "extension" : isCredit ? "credit" : "debit",
    direction: isCredit ? "in" : "out",
    amount: num(t.amount),
    title: topUp ? "Wallet top-up" : ext ? "Rental extended" : m.reason || (isCredit ? "Credit" : "Payment"),
    reason: m.reason && !topUp && !ext ? "" : m.reason || "",
    status: isCredit ? "credited" : "charged",
    method: t.stripePaymentIntentId ? "card" : "wallet",
    orderId: t.order ? String(t.order._id || t.order) : null,
    orderNumber: t.order?.orderNumber || null,
    serviceType: t.order?.service_type ? SERVICE_LABEL[t.order.service_type] || t.order.service_type : null,
    txnId: String(t._id),
  };
}

const KIND_GROUPS = {
  holds: ["hold", "overage_hold"],
  charges: ["charge", "overage_charge", "debit", "extension"],
  released: ["release", "overage_release", "refund"],
  wallet: ["topup", "credit"],
};

export async function getPaymentActivity(userId, query = {}) {
  const user = await User.findById(userId).select("balance").lean();
  if (!user) throw new NotFoundError("User not found");
  const uid = new mongoose.Types.ObjectId(String(userId));

  const [orders, txns] = await Promise.all([
    Order.find({ user: uid, isDeleted: { $ne: true } })
      .select("orderNumber service_type price total_price paymentId payment_type status refunded metadata overageHold overageTons overageAmount overageTax actualWeight includedTons overagePerTon createdAt updatedAt")
      .sort({ createdAt: -1 })
      .limit(500)
      .lean(),
    TransactionModel.find({
      user: uid,
      $or: [{ order: { $exists: false } }, { order: null }, { "metadata.flow": "order_extension" }],
    })
      .populate("order", "orderNumber service_type")
      .sort({ createdAt: -1 })
      .limit(500)
      .lean(),
  ]);

  let entries = [...orders.flatMap(entriesForOrder), ...txns.map(entryFromTxn)];

  const summary = {
    onHold: num(entries.filter((e) => e.status === "on_hold").reduce((s, e) => s + e.amount, 0)),
    charged: num(entries.filter((e) => e.direction === "out" && e.status === "charged").reduce((s, e) => s + e.amount, 0)),
    released: num(entries.filter((e) => e.kind === "release" || e.kind === "overage_release").filter((e) => e.status === "released").reduce((s, e) => s + e.amount, 0)),
    refunded: num(entries.filter((e) => e.kind === "refund").reduce((s, e) => s + e.amount, 0)),
    walletBalance: num(user.balance),
  };

  const group = String(query.group || "all");
  if (KIND_GROUPS[group]) entries = entries.filter((e) => KIND_GROUPS[group].includes(e.kind));
  if (query.method && query.method !== "all") entries = entries.filter((e) => e.method === query.method);
  const q = String(query.search || "").trim().toLowerCase();
  if (q) {
    entries = entries.filter((e) =>
      [e.orderNumber, e.title, e.reason, e.serviceType, e.txnId].some((v) => String(v || "").toLowerCase().includes(q)),
    );
  }

  entries.sort((a, b) => new Date(b.date || 0) - new Date(a.date || 0));
  const limit = Math.min(100, Math.max(1, Number(query.limit) || 20));
  const total = entries.length;
  const totalPages = Math.max(1, Math.ceil(total / limit));
  const page = Math.min(totalPages, Math.max(1, Number(query.page) || 1));

  return {
    entries: entries.slice((page - 1) * limit, page * limit),
    total,
    page,
    limit,
    totalPages,
    summary,
  };
}

export const getPaymentActivityController = async (req, res, next) => {
  try {
    const data = await getPaymentActivity(req.user._id, req.query);
    res.status(200).json({ success: true, data });
  } catch (error) {
    next(error);
  }
};
