/**
 * Mandatory temporary overage authorization ("overage hold") for card
 * dumpster orders.
 *
 *   Provider accepts  → base rental captured (existing) + a SEPARATE manual-
 *                        capture hold is placed. If either fails, no dispatch.
 *   Complete Job      → provider must choose:
 *     A. no_overage   → hold released, order closed.
 *     B. overage      → scale ticket required; overage is calculated with the
 *                        order's EXISTING included tons + per-ton rate, collected
 *                        from the hold (unused part released). Anything above
 *                        the hold is charged to the saved card. A failed
 *                        collection is flagged "payment_failed" — never shown
 *                        as paid.
 *   Daily job         → holds close to the ~7-day card authorization limit are
 *                        renewed on the same saved card (customer consented at
 *                        checkout); the old authorization is then cancelled.
 *
 * Pricing, included tonnage and overage rates are NOT changed here — the
 * overage maths re-uses computeOverageCharge() and the same rate resolution
 * as recordOrderWeight().
 */
import Order from "../models/Order.js";
import User from "../models/User.js";
import TransactionModel from "../models/Transaction.js";
import OverageHoldConfig, {
  DEFAULT_HOLD_AMOUNTS,
  HOLD_SIZE_KEYS,
} from "../models/OverageHoldConfig.js";
import logger from "../config/logger.js";
import { BadRequestError } from "./apiError.js";
import { computeOverageCharge } from "./commercialPricing.js";
import { notifyCommercialParties } from "./commercialNotify.js";
import { releaseHold, captureHold, stripeClient as stripe } from "./paymentHold.js";

const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const toCents = (dollars) => Math.round(Number(dollars) * 100);
const money = (n) => `$${Number(n || 0).toFixed(2)}`;

// Ask Stripe for an extended (up to ~30 day) authorization on holds the
// customer confirms at checkout. Only works when Stripe has enabled extended
// authorizations on the account (IC+ pricing or on request); otherwise leave
// this off. Off-session renewals never get an extension (card network rule).
const EXTENDED_AUTH_ENABLED =
  String(process.env.STRIPE_EXTENDED_AUTHORIZATION || "").toLowerCase() === "true";
// Renew a hold this long before its card-network deadline.
const RENEW_BEFORE_EXPIRY_MS = 36 * 60 * 60 * 1000;

/** Deadline + extended flag from a PaymentIntent with latest_charge expanded. */
function authorizationWindow(pi) {
  const charge = pi && typeof pi.latest_charge === "object" ? pi.latest_charge : null;
  const card = charge?.payment_method_details?.card || {};
  const captureBefore = Number(card.capture_before) || 0;
  return {
    expiresAt: captureBefore > 0 ? new Date(captureBefore * 1000) : null,
    extendedAuth: card.extended_authorization?.status === "enabled",
  };
}

/* ------------------------------------------------------------------ config */

const SIZE_ALIASES = {
  "6-8": ["6-8", "6", "8"],
  "10-12": ["10-12", "10", "12"],
  "14-16": ["14-16", "14", "15", "16"],
  "18-20": ["18-20", "18", "20"],
  30: ["30"],
  40: ["40"],
};

/** "10 yd", "10yd", "10", "10-12" → "10-12". Unknown → "". */
export function holdSizeKey(size) {
  const raw = String(size ?? "")
    .toLowerCase()
    .replace(/yards?|yd/g, "")
    .replace(/\s+/g, "")
    .trim();
  if (!raw) return "";
  for (const key of HOLD_SIZE_KEYS) {
    if (SIZE_ALIASES[key].includes(raw)) return key;
  }
  return "";
}

const HEAVY_PATTERN = /concrete|dirt|heavy|brick|asphalt|soil|rock|gravel/i;

/** Heavy = material, not size (concrete / dirt / heavy debris categories). */
export function isHeavyMaterialOrder(order) {
  const text = [order?.category, order?.subCategory]
    .filter(Boolean)
    .join(" ");
  return HEAVY_PATTERN.test(text);
}

function normalizeConfig(doc) {
  const src = doc?.toObject ? doc.toObject() : doc || {};
  const amounts = {};
  for (const key of HOLD_SIZE_KEYS) {
    const v = Number(src.amounts?.[key]);
    amounts[key] = Number.isFinite(v) && v >= 0 ? v : DEFAULT_HOLD_AMOUNTS[key];
  }
  return {
    enabled: src.enabled !== false,
    amounts,
    heavyAmount: Number.isFinite(Number(src.heavyAmount)) ? Number(src.heavyAmount) : 750,
    defaultAmount: Number.isFinite(Number(src.defaultAmount)) ? Number(src.defaultAmount) : 250,
    reauthAfterDays: Number(src.reauthAfterDays) || 6,
    updatedAt: src.updatedAt || null,
  };
}

export async function getHoldConfig() {
  let doc = await OverageHoldConfig.findOne({ key: "default" });
  if (!doc) doc = await OverageHoldConfig.create({ key: "default" });
  return normalizeConfig(doc);
}

export async function updateHoldConfig(payload = {}) {
  const current = await getHoldConfig();
  const next = normalizeConfig({
    ...current,
    ...payload,
    amounts: { ...current.amounts, ...(payload.amounts || {}) },
  });
  await OverageHoldConfig.findOneAndUpdate(
    { key: "default" },
    {
      $set: {
        enabled: next.enabled,
        amounts: next.amounts,
        heavyAmount: next.heavyAmount,
        defaultAmount: next.defaultAmount,
        reauthAfterDays: next.reauthAfterDays,
      },
    },
    { upsert: true, new: true },
  );
  return getHoldConfig();
}

/** Hold amount for a size + material, using the admin-configured table. */
export function holdAmountFor(config, { size, heavy }) {
  const sizeKey = holdSizeKey(size);
  if (heavy) return { amount: config.heavyAmount, sizeKey, heavy: true };
  const amount = sizeKey ? config.amounts[sizeKey] : config.defaultAmount;
  return { amount: Number(amount) || 0, sizeKey, heavy: false };
}

function orderSize(order) {
  return order?.dumbster?.size || order?.commercialSize || order?.dustbin?.size || "";
}

/**
 * Card dumpster orders only. Wallet (already paid from balance), invoice /
 * net-terms commercial and Builder Offer orders keep their own flows.
 */
export function isHoldEligible(order) {
  if (!order?.paymentId) return false;
  if (["wallet", "invoice"].includes(order.payment_type)) return false;
  if (order.builderOffer) return false;
  if (order.companyPaymentMethod === "invoice") return false;
  const service = order.service_type || "Dumbster";
  return service === "Dumbster" || Boolean(order.dumbster);
}

/** Existing included-tons / per-ton rate resolution (shared with recordOrderWeight). */
export function resolveOverageTerms(order) {
  const includedTons =
    order.includedTons != null
      ? Number(order.includedTons)
      : Number(order.dumbster?.tons || order.dustbin?.tons) || 2;
  const overagePerTon =
    order.overagePerTon != null
      ? Number(order.overagePerTon)
      : Number(order.dumbster?.overagePerTon || order.dustbin?.overagePerTon) || 85;
  const overageEnforced =
    order.overageEnforced !== false &&
    (Boolean(order.overageEnforced) || overagePerTon > 0);
  return { includedTons, overagePerTon, overageEnforced };
}

/* ---------------------------------------------------------- place / renew */

async function authorize({ customerId, paymentMethodId, amount, orderId, purpose }) {
  try {
    const pi = await stripe.paymentIntents.create({
      amount: toCents(amount),
      currency: "usd",
      customer: customerId,
      payment_method: paymentMethodId,
      capture_method: "manual",
      confirm: true,
      off_session: true,
      description: "BINS APP temporary overage hold (not a charge)",
      metadata: { orderId: String(orderId), flow: "overage_hold", purpose },
      expand: ["latest_charge"],
    });
    if (pi.status !== "requires_capture") {
      try {
        if (pi.status !== "canceled") await stripe.paymentIntents.cancel(pi.id);
      } catch (_) {
        /* ignore cancel race */
      }
      return { success: false, message: `Hold not authorized (status: ${pi.status})` };
    }
    return { success: true, paymentIntent: pi, ...authorizationWindow(pi) };
  } catch (error) {
    logger.error("overage hold authorization failed", { orderId: String(orderId), error: error.message });
    return { success: false, message: error.message || "Card hold failed" };
  }
}

async function cardFromBasePayment(order) {
  const pi = await stripe.paymentIntents.retrieve(order.paymentId);
  const paymentMethodId =
    typeof pi.payment_method === "string" ? pi.payment_method : pi.payment_method?.id;
  const customerId =
    (typeof pi.customer === "string" ? pi.customer : pi.customer?.id) ||
    order.user?.cus_id ||
    null;
  return { paymentMethodId, customerId };
}

/**
 * Place the overage hold at provider accept. Returns
 *   { success:true, skipped:true }     not required for this order / disabled
 *   { success:true, hold }             hold authorized (caller saves the order)
 *   { success:false, message }         block dispatch
 */
export async function placeOverageHold(order) {
  if (!isHoldEligible(order)) return { success: true, skipped: true };

  // Prefer the amount disclosed at checkout (snapshotted on the order);
  // fall back to the current admin settings for older orders.
  const quoted = order.metadata?.overageHoldQuote;
  let amount;
  let sizeKey;
  let heavy;
  if (quoted && typeof quoted === "object") {
    if (!quoted.enabled) return { success: true, skipped: true };
    amount = Number(quoted.amount) || 0;
    sizeKey = quoted.sizeKey || holdSizeKey(orderSize(order));
    heavy = Boolean(quoted.heavy);
  } else {
    const config = await getHoldConfig();
    if (!config.enabled) return { success: true, skipped: true };
    ({ amount, sizeKey, heavy } = holdAmountFor(config, {
      size: orderSize(order),
      heavy: isHeavyMaterialOrder(order),
    }));
  }
  if (!(amount > 0)) return { success: true, skipped: true };

  let card;
  try {
    card = await cardFromBasePayment(order);
  } catch (error) {
    return { success: false, message: error.message || "Payment not found" };
  }
  if (!card.paymentMethodId || !card.customerId) {
    return { success: false, message: "No saved card available for the overage hold" };
  }

  const result = await authorize({
    customerId: card.customerId,
    paymentMethodId: card.paymentMethodId,
    amount,
    orderId: order._id,
    purpose: "accept",
  });
  if (!result.success) return result;

  return {
    success: true,
    hold: {
      status: "active",
      paymentId: result.paymentIntent.id,
      paymentMethodId: card.paymentMethodId,
      amount,
      sizeKey,
      heavy,
      authorizedAt: new Date(),
      expiresAt: result.expiresAt,
      extendedAuth: result.extendedAuth,
      source: "base_card",
      reauthCount: 0,
    },
  };
}

/** Undo a freshly placed hold (e.g. the base rental capture then failed). */
export async function cancelPlacedHold(hold) {
  if (!hold?.paymentId) return;
  const res = await releaseHold(hold.paymentId);
  if (!res.success) logger.error("cancelPlacedHold failed", { paymentId: hold.paymentId, error: res.message });
}

/** Tell the customer their card could not be authorized (dispatch blocked). */
export async function notifyHoldFailure(order, message) {
  try {
    await notifyCommercialParties({
      customer: order.user,
      type: "payment_hold_failed",
      title: "Card authorization needed",
      description:
        "A provider tried to accept your dumpster order, but we couldn't authorize your card for the temporary overage hold. Please update your payment method so your order can be dispatched.",
      orderId: order._id.toString(),
      metadata: { action: "payment_hold_failed", reason: message || "" },
      notifyAdmin: true,
    });
  } catch (error) {
    logger.error("notifyHoldFailure failed", error);
  }
}

/**
 * Renew holds approaching the card authorization limit. Creates a new
 * authorization on the same saved card first, then cancels the old one, so
 * the order is never left without cover by our own action.
 */
export async function reauthorizeExpiringHolds() {
  const config = await getHoldConfig();
  const cutoff = new Date(Date.now() - config.reauthAfterDays * 24 * 60 * 60 * 1000);
  const renewBy = new Date(Date.now() + RENEW_BEFORE_EXPIRY_MS);
  // Pending orders too: a wallet order's hold is placed at checkout, before a
  // provider accepts. Holds with a known card deadline are renewed shortly
  // before it (extended authorizations can last ~30 days); older holds without
  // one fall back to the admin "renew after N days" setting.
  const orders = await Order.find({
    status: { $in: ["pending", "accepted"] },
    "overageHold.status": "active",
    $or: [
      { "overageHold.expiresAt": { $lte: renewBy } },
      { "overageHold.expiresAt": null, "overageHold.authorizedAt": { $lte: cutoff } },
    ],
  }).populate("user");

  let renewed = 0;
  let failed = 0;
  for (const order of orders) {
    const hold = order.overageHold;
    let customerId = order.user?.cus_id || null;
    try {
      const old = await stripe.paymentIntents.retrieve(hold.paymentId);
      customerId = (typeof old.customer === "string" ? old.customer : old.customer?.id) || customerId;
    } catch (_) {
      /* fall back to the user's customer id */
    }
    const result = await authorize({
      customerId,
      paymentMethodId: hold.paymentMethodId,
      amount: hold.amount,
      orderId: order._id,
      purpose: "reauthorization",
    });
    if (result.success) {
      const oldId = hold.paymentId;
      await Order.updateOne(
        { _id: order._id, "overageHold.paymentId": oldId, "overageHold.status": "active" },
        {
          $set: {
            "overageHold.paymentId": result.paymentIntent.id,
            "overageHold.authorizedAt": new Date(),
            "overageHold.expiresAt": result.expiresAt,
            "overageHold.extendedAuth": result.extendedAuth,
            "overageHold.reauthFailedAt": null,
            "overageHold.failureMessage": "",
          },
          $inc: { "overageHold.reauthCount": 1 },
        },
      );
      await releaseHold(oldId);
      renewed += 1;
    } else {
      failed += 1;
      // Only alert once per failure streak.
      const firstFailure = !hold.reauthFailedAt;
      await Order.updateOne(
        { _id: order._id },
        {
          $set: {
            "overageHold.reauthFailedAt": hold.reauthFailedAt || new Date(),
            "overageHold.failureMessage": result.message || "Re-authorization failed",
          },
        },
      );
      if (firstFailure) {
        await notifyCommercialParties({
          customer: order.user,
          type: "payment_hold_failed",
          title: "Card authorization needed",
          description:
            "We couldn't renew the temporary overage hold on your card for your active dumpster rental. Please update your payment method — any overage will be charged to your card on file after pickup.",
          orderId: order._id.toString(),
          metadata: { action: "overage_hold_reauth_failed", reason: result.message || "" },
          notifyAdmin: true,
        }).catch((err) => logger.error("reauth failure notify failed", err));
      }
    }
  }
  return { checked: orders.length, renewed, failed };
}

/**
 * Safety net: an order cancelled through any path must not keep the
 * customer's funds on hold.
 */
export async function releaseHoldsOnCancelledOrders() {
  const orders = await Order.find({
    status: "cancelled",
    "overageHold.status": "active",
  }).select("_id overageHold");
  let released = 0;
  for (const order of orders) {
    const res = await releaseHold(order.overageHold.paymentId);
    await Order.updateOne(
      { _id: order._id, "overageHold.status": "active" },
      {
        $set: {
          "overageHold.status": "released",
          "overageHold.releasedAt": new Date(),
          ...(res.success ? {} : { "overageHold.failureMessage": res.message || "" }),
        },
      },
    );
    released += 1;
  }
  return { released };
}

/* ---------------------------------------------------------------- settle */

async function chargeSavedCard({ customerId, paymentMethodId, amount, orderId }) {
  try {
    const pi = await stripe.paymentIntents.create(
      {
        amount: toCents(amount),
        currency: "usd",
        customer: customerId,
        payment_method: paymentMethodId,
        capture_method: "automatic",
        confirm: true,
        off_session: true,
        description: "BINS APP dumpster overage (tonnage above allowance)",
        metadata: { orderId: String(orderId), flow: "overage_extra_charge" },
      },
      { idempotencyKey: `overage-extra-${orderId}` },
    );
    if (pi.status !== "succeeded") {
      return { success: false, message: `Charge not completed (status: ${pi.status})`, paymentIntent: pi };
    }
    return { success: true, paymentIntent: pi };
  } catch (error) {
    logger.error("overage extra charge failed", { orderId: String(orderId), error: error.message });
    return { success: false, message: error.message || "Card charge failed" };
  }
}

/** Pay the collected overage to the provider (disposal is their cost). */
async function payProvider(order, paymentIntent, amount) {
  const accountId = order.to_id?.accountId;
  if (!accountId || !(amount > 0)) return null;
  try {
    const chargeId =
      typeof paymentIntent?.latest_charge === "string"
        ? paymentIntent.latest_charge
        : paymentIntent?.latest_charge?.id;
    const transfer = await stripe.transfers.create({
      amount: toCents(amount),
      currency: "usd",
      destination: accountId,
      transfer_group: order._id.toString(),
      ...(chargeId ? { source_transaction: chargeId } : {}),
      metadata: { orderId: order._id.toString(), flow: "overage_payout" },
    });
    await TransactionModel.create({
      user: order.to_id._id,
      order: order._id,
      amount,
      type: "credit",
      stripePaymentIntentId: paymentIntent?.id || null,
      metadata: { reason: "Dumpster overage (disposal tonnage) payout", flow: "overage_payout", transferId: transfer.id },
    });
    return transfer.id;
  } catch (error) {
    logger.error("overage payout transfer failed", { orderId: order._id.toString(), error: error.message });
    return null;
  }
}

/** True when this order still needs the provider's Complete Job choice. */
export function requiresCompletionChoice(order) {
  return ["active", "expired"].includes(order?.overageHold?.status);
}

/**
 * Validate the provider's Complete Job choice before anything is changed.
 * Throws BadRequestError with a provider-friendly message.
 */
export function validateCompletionChoice(order, completion) {
  const mode = completion?.mode;
  if (!["no_overage", "overage"].includes(mode)) {
    throw new BadRequestError(
      "Choose how to complete this job: “No overage” or “Overage — upload scale ticket”.",
    );
  }
  if (mode === "overage") {
    const weight = Number(completion.actualWeight);
    if (completion.actualWeight === "" || completion.actualWeight == null || !Number.isFinite(weight) || weight < 0) {
      throw new BadRequestError("Enter the total weight (tons) shown on the scale ticket.");
    }
    if (!completion.scaleSlipImage && !order.scaleSlipImage) {
      throw new BadRequestError("Upload the disposal scale ticket to complete with overage.");
    }
  }
  return mode;
}

/**
 * Settle the hold according to the provider's choice. Mutates and saves
 * `order` (a hydrated document with user + to_id populated). Never throws
 * for payment failures — those are recorded as "payment_failed" and the
 * customer + admin are notified. Returns a summary for the caller.
 */
export async function settleOverageHold(order, completion, operatorId) {
  const mode = validateCompletionChoice(order, completion);
  const hold = order.overageHold;

  // Lock: only one settlement per order (prevents double charging).
  const locked = await Order.findOneAndUpdate(
    { _id: order._id, "overageHold.status": { $in: ["active", "expired"] } },
    { $set: { "overageHold.status": "settling" } },
  );
  if (!locked) {
    throw new BadRequestError("This job's payment hold has already been settled.");
  }

  const orderId = order._id.toString();
  const summary = { mode, overageTons: 0, overageAmount: 0, collected: 0, unpaid: 0 };

  try {
    hold.completionMode = mode;

    if (mode === "no_overage") {
      const rel = hold.paymentId ? await releaseHold(hold.paymentId) : { success: true };
      if (!rel.success) hold.failureMessage = rel.message || "Release failed — authorization will lapse on its own";
      hold.status = "released";
      hold.releasedAt = new Date();
      hold.settledAt = new Date();
      order.overageTons = 0;
      order.overageAmount = 0;
      order.overageStatus = "none";
      await order.save();

      notifyCommercialParties({
        actorId: operatorId,
        customer: order.user,
        type: "overage_hold_released",
        title: "Job complete — no overage",
        description: `Your dumpster job is complete with no overage. The temporary hold of ${money(hold.amount)} on your card has been released.`,
        orderId,
        metadata: { action: "overage_hold_released", holdAmount: hold.amount },
        notifyAdmin: false,
      }).catch((err) => logger.error("no-overage notify failed", err));
      return summary;
    }

    // ---- overage path: evidenced, calculated at the EXISTING rate
    const weight = Number(completion.actualWeight);
    const terms = resolveOverageTerms(order);
    const overage = computeOverageCharge({ actualWeight: weight, ...terms });
    const amount = round2(overage.amount);

    order.actualWeight = weight;
    if (completion.scaleSlipImage) order.scaleSlipImage = completion.scaleSlipImage;
    order.includedTons = terms.includedTons;
    order.overagePerTon = terms.overagePerTon;
    order.weightRecordedAt = new Date();
    if (operatorId) order.weightRecordedBy = operatorId;
    order.overageTons = overage.overageTons;
    order.overageAmount = amount;
    summary.overageTons = overage.overageTons;
    summary.overageAmount = amount;

    let collected = 0;
    let captureIntent = null;
    if (amount > 0 && hold.paymentId && hold.status !== "expired") {
      const fromHold = round2(Math.min(amount, hold.amount));
      const cap = await captureHold(hold.paymentId, { amountToCapture: fromHold });
      if (cap.success && !cap.alreadyCaptured) {
        collected = round2((cap.paymentIntent?.amount_received || toCents(fromHold)) / 100);
        captureIntent = cap.paymentIntent;
        hold.capturedAmount = collected;
      } else if (!cap.success) {
        hold.failureMessage = cap.message || "Hold capture failed";
      }
    } else if (hold.paymentId) {
      // Nothing to collect from the hold → release it in full.
      await releaseHold(hold.paymentId);
    }

    let remaining = round2(amount - collected);
    let extraIntent = null;
    if (remaining > 0) {
      let customerId = order.user?.cus_id || null;
      try {
        const base = await stripe.paymentIntents.retrieve(order.paymentId || hold.paymentId);
        customerId = (typeof base.customer === "string" ? base.customer : base.customer?.id) || customerId;
      } catch (_) {
        /* use the user's customer id */
      }
      const extra = await chargeSavedCard({
        customerId,
        paymentMethodId: hold.paymentMethodId,
        amount: remaining,
        orderId,
      });
      if (extra.success) {
        extraIntent = extra.paymentIntent;
        hold.extraChargeAmount = remaining;
        hold.extraChargePaymentId = extra.paymentIntent.id;
        collected = round2(collected + remaining);
        remaining = 0;
      } else {
        hold.failureMessage = extra.message || hold.failureMessage || "Card charge failed";
      }
    }

    summary.collected = collected;
    summary.unpaid = remaining;
    hold.unpaidAmount = remaining;
    hold.settledAt = new Date();
    hold.releasedAt = new Date();
    hold.status = remaining > 0 ? "payment_failed" : amount > 0 ? "settled" : "released";
    order.overageStatus = remaining > 0 ? "payment_failed" : amount > 0 ? "collected" : "none";
    await order.save();

    const customerId = order.user?._id || order.user;
    if (collected > 0) {
      await TransactionModel.create({
        user: customerId,
        order: order._id,
        amount: collected,
        type: "debit",
        stripePaymentIntentId: captureIntent?.id || extraIntent?.id || null,
        metadata: {
          reason: `Dumpster overage tonnage fee (${overage.overageTons} tons @ $${terms.overagePerTon}/ton)`,
          flow: "overage_hold_collection",
          actualWeight: weight,
          includedTons: terms.includedTons,
          overageTons: overage.overageTons,
          overageAmount: amount,
          fromHold: hold.capturedAmount || 0,
          extraCharge: hold.extraChargeAmount || 0,
          scaleSlipImage: order.scaleSlipImage || null,
        },
      });
      const transferIds = [];
      if (captureIntent && hold.capturedAmount > 0) {
        const id = await payProvider(order, captureIntent, hold.capturedAmount);
        if (id) transferIds.push(id);
      }
      if (extraIntent && hold.extraChargeAmount > 0) {
        const id = await payProvider(order, extraIntent, hold.extraChargeAmount);
        if (id) transferIds.push(id);
      }
      if (transferIds.length) {
        order.metadata = { ...(order.metadata || {}), overagePayoutTransferIds: transferIds };
        order.markModified("metadata");
        await order.save();
      }
    }

    const breakdown = `Actual weight ${weight} tons · included ${terms.includedTons} tons · excess ${overage.overageTons} tons × ${money(terms.overagePerTon)}/ton = ${money(amount)}.`;
    const notifyMeta = {
      action: "overage_collected",
      actualWeight: weight,
      includedTons: terms.includedTons,
      overageTons: overage.overageTons,
      overagePerTon: terms.overagePerTon,
      overageAmount: amount,
      collected,
      unpaid: remaining,
      holdAmount: hold.amount,
      scaleSlipImage: order.scaleSlipImage || null,
    };
    if (remaining > 0) {
      notifyCommercialParties({
        actorId: operatorId,
        customer: order.user,
        type: "overage_payment_failed",
        title: "Overage payment needs attention",
        description: `${breakdown} We couldn't collect ${money(remaining)} from your card. Please update your payment method — our team will follow up.`,
        orderId,
        metadata: { ...notifyMeta, action: "overage_payment_failed" },
        notifyAdmin: true,
      }).catch((err) => logger.error("overage failure notify failed", err));
    } else {
      notifyCommercialParties({
        actorId: operatorId,
        customer: order.user,
        type: "overage_recorded",
        title: amount > 0 ? "Job complete — overage charged" : "Job complete — no overage",
        description:
          amount > 0
            ? `${breakdown} ${money(collected)} was charged and the rest of the ${money(hold.amount)} temporary hold was released. The scale ticket is attached to your order.`
            : `${breakdown} No overage was due, so the ${money(hold.amount)} temporary hold was released.`,
        orderId,
        metadata: notifyMeta,
        notifyAdmin: false,
      }).catch((err) => logger.error("overage notify failed", err));
    }
    return summary;
  } catch (error) {
    // Unexpected error: put the hold back so the provider can retry, unless
    // money already moved (then flag for review instead of risking a repeat).
    const moved = Boolean(hold.capturedAmount || hold.extraChargePaymentId);
    await Order.updateOne(
      { _id: order._id },
      {
        $set: {
          "overageHold.status": moved ? "payment_failed" : "active",
          "overageHold.failureMessage": error.message || "Settlement error",
        },
      },
    ).catch(() => {});
    logger.error("settleOverageHold failed", { orderId, error: error.message });
    throw error;
  }
}

/** Public quote for the checkout disclosure. */
export async function quoteHold({ size, category, subCategory }) {
  const config = await getHoldConfig();
  if (!config.enabled) return { enabled: false, amount: 0 };
  const { amount, sizeKey, heavy } = holdAmountFor(config, {
    size,
    heavy: isHeavyMaterialOrder({ category, subCategory }),
  });
  return { enabled: amount > 0, amount, sizeKey, heavy };
}


/* ------------------------------------------------- wallet-paid rentals */
/*
 * Client decision (Dec 2026): a wallet-paid dumpster rental still needs a
 * real card authorization hold for tonnage overage — saving a card is not
 * enough, and no extra wallet balance is held. The customer confirms a
 * separate manual-capture PaymentIntent at checkout; it is verified when the
 * request is sent and stored as order.overageHold (source "wallet_checkout").
 * From there it follows the same renew / settle / release path as card
 * orders: capture only the actual overage, release the rest.
 */

export const OVERAGE_CARD_REQUIRED = "OVERAGE_CARD_REQUIRED";

async function ensureStripeCustomer(userId) {
  const user = await User.findById(userId).select("cus_id email first_name last_name");
  if (!user) throw new BadRequestError("User not found");
  if (user.cus_id) return user.cus_id;
  const customer = await stripe.customers.create({
    ...(user.email ? { email: user.email } : {}),
    metadata: { userId: String(user._id) },
  });
  user.cus_id = customer.id;
  await user.save();
  return customer.id;
}

/**
 * Create the checkout overage hold for a wallet-paid dumpster rental. The
 * amount always comes from the server-side quote, never from the client.
 */
export async function createWalletOverageHoldIntent(userId, { size, category, subCategory } = {}) {
  const quote = await quoteHold({ size, category, subCategory });
  if (!quote.enabled || !(quote.amount > 0)) return { required: false, quote };
  const customerId = await ensureStripeCustomer(userId);
  const pi = await stripe.paymentIntents.create({
    amount: toCents(quote.amount),
    currency: "usd",
    customer: customerId,
    capture_method: "manual",
    payment_method_types: ["card"],
    // Lets us renew the hold and charge any overage above it off-session.
    setup_future_usage: "off_session",
    ...(EXTENDED_AUTH_ENABLED
      ? { payment_method_options: { card: { request_extended_authorization: "if_available" } } }
      : {}),
    description: "BINS APP temporary overage hold (not a charge)",
    metadata: {
      userId: String(userId),
      flow: "overage_hold",
      purpose: "wallet_checkout",
      sizeKey: quote.sizeKey || "",
      heavy: quote.heavy ? "true" : "false",
    },
  });
  return {
    required: true,
    clientSecret: pi.client_secret,
    paymentId: pi.id,
    amount: quote.amount,
    quote,
  };
}

/**
 * Check the overage hold sent with a wallet booking. Returns
 *   { required:false }                          no hold needed (disabled / $0)
 *   { required:true, ok:false, code?, message } booking must be refused
 *   { required:true, ok:true, hold }            save `hold` as order.overageHold
 */
export async function resolveWalletOverageHold({
  userId,
  overageHoldPaymentId,
  size,
  category,
  subCategory,
}) {
  const quote = await quoteHold({ size, category, subCategory });
  if (!quote.enabled || !(quote.amount > 0)) return { required: false, quote };

  const fail = (message, extra = {}) => ({ required: true, ok: false, quote, message, ...extra });
  if (!overageHoldPaymentId) {
    return fail(
      `A card is required for the temporary ${money(quote.amount)} overage hold on dumpster rentals, even when you pay with your wallet.`,
      { code: OVERAGE_CARD_REQUIRED },
    );
  }

  let pi;
  try {
    pi = await stripe.paymentIntents.retrieve(overageHoldPaymentId, { expand: ["latest_charge"] });
  } catch (error) {
    return fail("Overage hold not found. Please add your card again.", { code: OVERAGE_CARD_REQUIRED });
  }
  if (pi.metadata?.flow !== "overage_hold" || pi.metadata?.purpose !== "wallet_checkout") {
    return fail("This payment can't be used as the overage hold.");
  }
  if (String(pi.metadata?.userId || "") !== String(userId)) {
    logger.warn("wallet overage hold: owner mismatch", { paymentId: pi.id, userId: String(userId) });
    return fail("Overage hold does not belong to this account.");
  }
  if (pi.status !== "requires_capture") {
    return fail(`Overage hold is not active (status: ${pi.status}). Please add your card again.`, {
      code: OVERAGE_CARD_REQUIRED,
    });
  }
  const heldCents = Number(pi.amount_capturable || pi.amount || 0);
  if (heldCents < toCents(quote.amount)) {
    return fail("The overage hold amount is out of date. Please add your card again.", {
      code: OVERAGE_CARD_REQUIRED,
    });
  }
  if (await Order.exists({ "overageHold.paymentId": pi.id })) {
    return fail("This overage hold is already used by another order.");
  }

  const paymentMethodId =
    typeof pi.payment_method === "string" ? pi.payment_method : pi.payment_method?.id;
  const { expiresAt, extendedAuth } = authorizationWindow(pi);
  return {
    required: true,
    ok: true,
    quote,
    hold: {
      status: "active",
      paymentId: pi.id,
      paymentMethodId: paymentMethodId || null,
      amount: round2(heldCents / 100),
      sizeKey: quote.sizeKey || "",
      heavy: Boolean(quote.heavy),
      authorizedAt: new Date((Number(pi.created) || Date.now() / 1000) * 1000),
      expiresAt,
      extendedAuth,
      source: "wallet_checkout",
      reauthCount: 0,
    },
  };
}

/** Release a checkout overage hold that did not end up on an order. */
export async function releaseUnusedWalletHold(paymentId) {
  if (!paymentId) return;
  try {
    if (await Order.exists({ "overageHold.paymentId": paymentId })) return;
    const pi = await stripe.paymentIntents.retrieve(paymentId);
    if (pi.metadata?.flow !== "overage_hold" || pi.metadata?.purpose !== "wallet_checkout") return;
    if (pi.status === "requires_capture" || pi.status === "requires_payment_method" || pi.status === "requires_confirmation") {
      await stripe.paymentIntents.cancel(pi.id);
    }
  } catch (error) {
    logger.warn("releaseUnusedWalletHold failed", { paymentId, error: error.message });
  }
}

/**
 * At provider accept: make sure a wallet order's checkout hold is still
 * authorized. A lapsed one is replaced on the same card (off-session); if
 * that fails the caller must not dispatch. Orders without a hold (created
 * before this change) pass through unchanged.
 */
export async function ensureWalletHoldActive(order) {
  const hold = order?.overageHold;
  if (!hold?.paymentId || hold.status !== "active") return { success: true, skipped: true };
  try {
    const pi = await stripe.paymentIntents.retrieve(hold.paymentId);
    if (pi.status === "requires_capture") return { success: true };
  } catch (_) {
    /* treat as lapsed and try to replace */
  }
  if (!hold.paymentMethodId) {
    return { success: false, message: "The overage hold on the customer's card has expired." };
  }
  let customerId = order.user?.cus_id || null;
  if (!customerId) {
    const owner = await User.findById(order.user?._id || order.user).select("cus_id").lean();
    customerId = owner?.cus_id || null;
  }
  const result = await authorize({
    customerId,
    paymentMethodId: hold.paymentMethodId,
    amount: hold.amount,
    orderId: order._id,
    purpose: "accept_replace",
  });
  if (!result.success) return result;
  const update = {
    "overageHold.paymentId": result.paymentIntent.id,
    "overageHold.authorizedAt": new Date(),
    "overageHold.expiresAt": result.expiresAt,
    "overageHold.extendedAuth": result.extendedAuth,
    "overageHold.reauthFailedAt": null,
    "overageHold.failureMessage": "",
  };
  await Order.updateOne(
    { _id: order._id, "overageHold.paymentId": hold.paymentId },
    { $set: update, $inc: { "overageHold.reauthCount": 1 } },
  );
  hold.paymentId = result.paymentIntent.id;
  hold.authorizedAt = update["overageHold.authorizedAt"];
  hold.expiresAt = result.expiresAt;
  hold.extendedAuth = result.extendedAuth;
  return { success: true, replaced: true };
}
