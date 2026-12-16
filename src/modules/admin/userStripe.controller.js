import mongoose from "mongoose";
import Stripe from "stripe";
import config from "../../config/env.js";
import logger from "../../config/logger.js";
import User from "../../models/User.js";
import { getCards } from "../payment/cards.js";
import { BadRequestError, NotFoundError } from "../../utils/apiError.js";

const stripe = new Stripe(config.get("stripe.secretKey"));
const testMode = String(config.get("stripe.secretKey") || "").startsWith("sk_test");
const dashboard = (path) => `https://dashboard.stripe.com${testMode ? "/test" : ""}/${path}`;

const addressOf = (a) =>
  a
    ? [a.line1, a.line2, a.city, a.state, a.postal_code, a.country].filter(Boolean).join(", ") || null
    : null;

/** Plain summary of a Stripe Connect account (no secrets, no full bank numbers). */
function connectSummary(acc) {
  const ext = (acc.external_accounts?.data || []).map((x) =>
    x.object === "bank_account"
      ? {
          kind: "bank",
          name: x.bank_name || "Bank account",
          last4: x.last4,
          currency: x.currency,
          country: x.country,
          holder: x.account_holder_name || null,
          isDefault: Boolean(x.default_for_currency),
          status: x.status || null,
        }
      : {
          kind: "card",
          name: x.brand || "Card",
          last4: x.last4,
          currency: x.currency,
          country: x.country,
          isDefault: Boolean(x.default_for_currency),
        },
  );
  const bp = acc.business_profile || {};
  const co = acc.company || null;
  const ind = acc.individual || null;
  return {
    id: acc.id,
    type: acc.type,
    country: acc.country,
    currency: acc.default_currency,
    email: acc.email || null,
    createdAt: acc.created ? new Date(acc.created * 1000) : null,
    chargesEnabled: Boolean(acc.charges_enabled),
    payoutsEnabled: Boolean(acc.payouts_enabled),
    detailsSubmitted: Boolean(acc.details_submitted),
    businessType: acc.business_type || null,
    business: {
      name: bp.name || co?.name || null,
      url: bp.url || null,
      supportEmail: bp.support_email || null,
      supportPhone: bp.support_phone || null,
      supportAddress: addressOf(bp.support_address),
      description: bp.product_description || null,
      mcc: bp.mcc || null,
    },
    company: co
      ? {
          name: co.name || null,
          phone: co.phone || null,
          address: addressOf(co.address),
          taxIdProvided: Boolean(co.tax_id_provided),
          structure: co.structure || null,
        }
      : null,
    individual: ind
      ? {
          name: [ind.first_name, ind.last_name].filter(Boolean).join(" ") || null,
          email: ind.email || null,
          phone: ind.phone || null,
          address: addressOf(ind.address),
          idVerified: ind.verification?.status === "verified",
        }
      : null,
    payoutSchedule: acc.settings?.payouts?.schedule
      ? {
          interval: acc.settings.payouts.schedule.interval,
          delayDays: acc.settings.payouts.schedule.delay_days,
        }
      : null,
    requirements: {
      currentlyDue: acc.requirements?.currently_due || [],
      pastDue: acc.requirements?.past_due || [],
      disabledReason: acc.requirements?.disabled_reason || null,
    },
    payoutAccounts: ext,
    dashboardUrl: dashboard(`connect/accounts/${acc.id}`),
  };
}

const sumBy = (list = []) => list.reduce((t, b) => t + Number(b.amount || 0), 0) / 100;

/**
 * GET /api/admin/users/:id/stripe
 * Saved cards on the user's Stripe customer, and (for owners) their Stripe Connect
 * account: status, business details, payout bank, balance. Each part fails on its own.
 */
export async function getUserStripe(req, res, next) {
  try {
    const { id } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id)) throw new BadRequestError("Invalid user id");
    const user = await User.findById(id).select("cus_id accountId accountId_verified role type name comp_name").lean();
    if (!user) throw new NotFoundError("User not found");

    const cardsPart = (async () => {
      if (!user.cus_id) return { customerId: null, cards: [] };
      try {
        const data = await getCards(id);
        // Stripe has no holder name when the card form didn't ask for one: show the account name instead.
        const fallbackName = user.name || user.comp_name || null;
        data.cards = (data.cards || []).map((c) => ({
          ...c,
          holderFromAccount: !c.name && Boolean(fallbackName),
          name: c.name || fallbackName,
        }));
        return { customerId: user.cus_id, dashboardUrl: dashboard(`customers/${user.cus_id}`), ...data };
      } catch (e) {
        logger.warn("admin user stripe cards failed", { userId: id, error: e?.message });
        return { customerId: user.cus_id, cards: [], error: e?.message || "Could not load cards from Stripe" };
      }
    })();

    const connectPart = (async () => {
      if (!user.accountId) return null;
      try {
        const acc = await stripe.accounts.retrieve(user.accountId);
        // Express accounts often leave the payout bank out of retrieve(): list it on its own.
        if (!acc.external_accounts?.data?.length) {
          try {
            const ext = await stripe.accounts.listExternalAccounts(user.accountId, { limit: 10 });
            acc.external_accounts = { data: ext.data || [] };
          } catch (e) {
            logger.warn("admin user stripe external accounts failed", { userId: id, error: e?.message });
          }
        }
        const summary = connectSummary(acc);
        try {
          const bal = await stripe.balance.retrieve({}, { stripeAccount: user.accountId });
          summary.balance = { available: sumBy(bal.available), pending: sumBy(bal.pending) };
        } catch {
          summary.balance = null;
        }
        return summary;
      } catch (e) {
        logger.warn("admin user stripe connect failed", { userId: id, error: e?.message });
        return { id: user.accountId, error: e?.message || "Could not load the Stripe account" };
      }
    })();

    const [cards, connect] = await Promise.all([cardsPart, connectPart]);
    res.json({
      success: true,
      data: { cards, connect, accountVerified: Boolean(user.accountId_verified) },
    });
  } catch (error) {
    next(error);
  }
}
