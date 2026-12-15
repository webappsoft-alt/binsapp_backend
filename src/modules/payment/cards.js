/**
 * Saved cards ("My cards") for customers.
 *
 * Cards live on the user's Stripe customer (`user.cus_id`); a card is saved
 * there when the customer pays with "save card" (setup_future_usage) or adds
 * one here with a $0 SetupIntent. The customer picks:
 *   - paymentCardId: the card offered first at checkout,
 *   - holdCardId:    the card used for the overage (extra weight) hold.
 * Both can be the same card ("use one card for both").
 */
import Stripe from "stripe";
import config from "../../config/env.js";
import logger from "../../config/logger.js";
import User from "../../models/User.js";
import { BadRequestError, NotFoundError } from "../../utils/apiError.js";

const stripe = new Stripe(config.get("stripe.secretKey"));

async function loadUser(userId) {
  const user = await User.findById(userId).select("cus_id cardPrefs email name phone");
  if (!user) throw new NotFoundError("User not found");
  return user;
}

async function ensureCustomer(user) {
  if (user.cus_id) return user.cus_id;
  const customer = await stripe.customers.create({
    email: user.email || undefined,
    name: user.name || undefined,
    metadata: { userId: String(user._id) },
  });
  user.cus_id = customer.id;
  await user.save();
  return customer.id;
}

function toCard(pm) {
  const c = pm.card || {};
  return {
    id: pm.id,
    brand: c.brand || "card",
    last4: c.last4 || "",
    expMonth: c.exp_month || null,
    expYear: c.exp_year || null,
    funding: c.funding || null,
    wallet: c.wallet?.type || null,
    name: pm.billing_details?.name || null,
    createdAt: pm.created ? new Date(pm.created * 1000) : null,
  };
}

async function listStripeCards(customerId) {
  if (!customerId) return [];
  const res = await stripe.paymentMethods.list({ customer: customerId, type: "card", limit: 20 });
  // Same card saved twice (e.g. paid twice with "save") → show it once.
  const seen = new Set();
  return (res.data || []).filter((pm) => {
    const fp = pm.card?.fingerprint;
    const key = fp ? `${fp}-${pm.card?.exp_month}-${pm.card?.exp_year}` : pm.id;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** Keep prefs pointing at saved cards; with one card, it is used for both. */
function resolvePrefs(user, cards) {
  const ids = new Set(cards.map((c) => c.id));
  let paymentCardId = ids.has(user.cardPrefs?.paymentCardId) ? user.cardPrefs.paymentCardId : null;
  let holdCardId = ids.has(user.cardPrefs?.holdCardId) ? user.cardPrefs.holdCardId : null;
  if (cards.length && !paymentCardId) paymentCardId = cards[0].id;
  if (cards.length && !holdCardId) holdCardId = paymentCardId;
  return { paymentCardId, holdCardId, sameCard: Boolean(paymentCardId) && paymentCardId === holdCardId };
}

export async function getCards(userId) {
  const user = await loadUser(userId);
  const pms = await listStripeCards(user.cus_id);
  const cards = pms.map(toCard);
  const prefs = resolvePrefs(user, cards);
  return {
    cards: cards.map((c) => ({
      ...c,
      isPaymentCard: c.id === prefs.paymentCardId,
      isHoldCard: c.id === prefs.holdCardId,
    })),
    ...prefs,
  };
}

export async function createCardSetup(userId) {
  const user = await loadUser(userId);
  const customerId = await ensureCustomer(user);
  const si = await stripe.setupIntents.create({
    customer: customerId,
    payment_method_types: ["card"],
    usage: "off_session",
    metadata: { userId: String(user._id), flow: "my_cards_add" },
  });
  return { clientSecret: si.client_secret, setupIntentId: si.id };
}

/**
 * body: { paymentCardId?, holdCardId?, sameCard? }
 * sameCard: true → the hold uses the payment card.
 */
/**
 * Keep the Stripe customer in step with the app's choice:
 * - payment card → customer's default payment method (Stripe dashboard shows it as Default)
 * - hold card → customer metadata "bins_hold_card"
 * Best effort: a Stripe error is logged, the app's own choice is still saved.
 */
async function syncPrefsToStripe(user) {
  if (!user?.cus_id) return;
  const prefs = user.cardPrefs || {};
  try {
    await stripe.customers.update(user.cus_id, {
      invoice_settings: { default_payment_method: prefs.paymentCardId || "" },
      metadata: { bins_hold_card: prefs.holdCardId || "" },
    });
  } catch (error) {
    logger.error("card prefs Stripe sync failed", { userId: String(user._id), error: error.message });
  }
}

export async function setCardPrefs(userId, body = {}) {
  const user = await loadUser(userId);
  const pms = await listStripeCards(user.cus_id);
  const ids = new Set(pms.map((p) => p.id));
  const current = resolvePrefs(user, pms.map(toCard));

  const paymentCardId = body.paymentCardId ?? current.paymentCardId;
  let holdCardId = body.holdCardId ?? current.holdCardId;
  if (body.sameCard === true) holdCardId = paymentCardId;

  for (const id of [paymentCardId, holdCardId]) {
    if (id && !ids.has(id)) throw new BadRequestError("That card is not saved on your account");
  }
  user.cardPrefs = { paymentCardId: paymentCardId || null, holdCardId: holdCardId || null };
  await user.save();
  await syncPrefsToStripe(user);
  return getCards(userId);
}

export async function removeCard(userId, cardId) {
  const user = await loadUser(userId);
  if (!user.cus_id) throw new NotFoundError("Card not found");
  let pm;
  try {
    pm = await stripe.paymentMethods.retrieve(cardId);
  } catch {
    throw new NotFoundError("Card not found");
  }
  const pmCustomer = typeof pm.customer === "string" ? pm.customer : pm.customer?.id;
  if (pmCustomer !== user.cus_id) throw new NotFoundError("Card not found");

  // Holds already placed keep working on Stripe; new holds need a card.
  await stripe.paymentMethods.detach(cardId);
  const prefs = { ...(user.cardPrefs?.toObject?.() || user.cardPrefs || {}) };
  if (prefs.paymentCardId === cardId) prefs.paymentCardId = null;
  if (prefs.holdCardId === cardId) prefs.holdCardId = null;
  user.cardPrefs = prefs;
  await user.save();
  await syncPrefsToStripe(user);
  logger.info("card removed", { userId: String(userId), cardId });
  return getCards(userId);
}

const wrap = (fn) => async (req, res, next) => {
  try {
    const data = await fn(req);
    res.status(200).json({ success: true, data });
  } catch (error) {
    if (error?.type?.startsWith?.("Stripe")) {
      return next(new BadRequestError(error.message || "Card request failed"));
    }
    next(error);
  }
};

export const getCardsController = wrap((req) => getCards(req.user._id));
export const createCardSetupController = wrap((req) => createCardSetup(req.user._id));
export const setCardPrefsController = wrap((req) => setCardPrefs(req.user._id, req.body));
export const removeCardController = wrap((req) => removeCard(req.user._id, req.params.cardId));
