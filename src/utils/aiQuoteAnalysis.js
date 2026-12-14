import mongoose from "mongoose";
import AiQuoteAnalysis from "../models/AiQuoteAnalysis.js";
import JunkRemovalAdminConfiguration from "../models/JunkRemovalAdminConfiguration.js";
import TreeRemovalAdminConfiguration from "../models/TreeRemovalAdminConfiguration.js";
import logger from "../config/logger.js";

// Same thresholds the AI pricing engines and the web form use.
export const AI_REVIEW_CONFIDENCE_MIN = 70;
export const AI_QUOTE_VALID_HOURS = 7 * 24;
const MAX_ITEMS_DEFAULT = 10;
const MAX_IDS = 25;

const toNumber = (v) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

/** Read price, confidence and the review decision out of an AI result. */
export function summarizeAiResult(result) {
  const pricing = result?.pricing_result || {};
  const detection = result?.ai_detection || {};
  const confidence = toNumber(detection.confidence_score);
  const aiQuote = toNumber(pricing.final_quote ?? pricing.quote);
  const reasons = [
    ...new Set(
      [
        ...(Array.isArray(pricing.manual_review_reasons) ? pricing.manual_review_reasons : []),
        ...(Array.isArray(detection.manual_review_reasons) ? detection.manual_review_reasons : []),
      ]
        .map((r) => String(r || "").trim())
        .filter(Boolean),
    ),
  ];
  if (confidence == null || confidence < AI_REVIEW_CONFIDENCE_MIN) {
    if (!reasons.some((r) => /confidence/i.test(r))) {
      reasons.push(
        confidence == null
          ? "AI confidence score missing"
          : `Low AI image confidence score (${confidence}%)`,
      );
    }
  }
  if (aiQuote == null || aiQuote <= 0) reasons.push("AI quote missing");
  const requiresManualReview = Boolean(pricing.manual_review_required) || reasons.length > 0;
  return { aiQuote, confidence, reasons, requiresManualReview };
}

/** Save an AI result. Never throws: a failed save only means no id goes back. */
export async function recordAiQuoteAnalysis({
  userId,
  serviceType,
  imageUrls,
  region,
  result,
  source = "app",
  sessionId = null,
}) {
  try {
    const summary = summarizeAiResult(result);
    const doc = await AiQuoteAnalysis.create({
      userId: userId && mongoose.isValidObjectId(userId) ? userId : null,
      serviceType,
      source,
      sessionId,
      imageUrls: Array.isArray(imageUrls) ? imageUrls.slice(0, 10).map(String) : [],
      region: String(region || "global"),
      result,
      ...summary,
      expiresAt: new Date(Date.now() + AI_QUOTE_VALID_HOURS * 3600 * 1000),
    });
    return doc;
  } catch (err) {
    logger.error("ai_quote.record_failed", { serviceType, message: err?.message });
    return null;
  }
}

/** Every AI quote id the booking carries (one per pile / tree). */
export function collectAiAnalysisIds({ aiAnalysisIds, metadata } = {}) {
  const raw = [];
  const push = (v) => {
    if (Array.isArray(v)) v.forEach(push);
    else if (v) raw.push(String(v));
  };
  push(aiAnalysisIds);
  if (metadata && typeof metadata === "object") {
    push(metadata.aiAnalysisIds);
    push(metadata.aiAnalysisId);
  }
  return [...new Set(raw)].filter((id) => mongoose.isValidObjectId(id)).slice(0, MAX_IDS);
}

async function loadRules(serviceType) {
  const Model =
    serviceType === "Junk Removal"
      ? JunkRemovalAdminConfiguration
      : TreeRemovalAdminConfiguration;
  const cfg = await Model.findOne().sort({ updatedAt: -1 }).lean();
  const rules = cfg?.global_rules || {};
  const maxRaw =
    serviceType === "Junk Removal" ? rules.max_piles_per_booking : rules.max_trees_per_booking;
  return {
    minPriceFloor: toNumber(rules.min_price_floor) || 0,
    maxInstantQuote: toNumber(rules.max_instant_quote) || 0,
    maxItems: Math.max(1, Math.round(toNumber(maxRaw) || MAX_ITEMS_DEFAULT)),
  };
}

/**
 * Check a junk / tree booking that has no admin-approved review against the
 * server's saved AI quotes. Returns { ok: true } or { ok: false, code, message }.
 */
export async function verifyAiQuoteForBooking({
  userId,
  serviceType,
  price,
  aiAnalysisIds,
  metadata,
}) {
  const ids = collectAiAnalysisIds({ aiAnalysisIds, metadata });
  const fail = (code, message, extra = {}) => {
    logger.warn("ai_quote.booking_rejected", {
      code,
      userId: String(userId || ""),
      serviceType,
      ids,
      price: toNumber(price),
      ...extra,
    });
    return { ok: false, code, message, title: "Quote Check" };
  };

  if (ids.length === 0) {
    return fail(
      "AI_QUOTE_REQUIRED",
      "We couldn't find the photo quote for this job. Please analyze your photos again, or ask for a custom quote.",
    );
  }

  const docs = await AiQuoteAnalysis.find({ _id: { $in: ids } }).lean();
  if (docs.length !== ids.length) {
    return fail("AI_QUOTE_INVALID", "This photo quote is not valid. Please analyze your photos again.");
  }

  const now = Date.now();
  for (const d of docs) {
    if (d.serviceType !== serviceType) {
      return fail("AI_QUOTE_INVALID", "This photo quote is for a different service.");
    }
    if (d.userId && String(d.userId) !== String(userId)) {
      return fail("AI_QUOTE_INVALID", "This photo quote belongs to another account.");
    }
    if (new Date(d.expiresAt).getTime() < now) {
      return fail("AI_QUOTE_EXPIRED", "This photo quote has expired. Please analyze your photos again.");
    }
  }

  const rules = await loadRules(serviceType);
  const reasons = [...new Set(docs.flatMap((d) => (d.requiresManualReview ? d.reasons || [] : [])))];
  if (docs.some((d) => d.requiresManualReview) && reasons.length === 0) {
    reasons.push("AI flagged this job for manual review");
  }
  const itemCount = Math.max(ids.length, Math.round(toNumber(metadata?.itemCount) || 0));
  if (itemCount > rules.maxItems) {
    reasons.push(`More than ${rules.maxItems} items in one booking`);
  }
  const sentPrice = toNumber(price) || 0;
  if (rules.maxInstantQuote > 0 && sentPrice > rules.maxInstantQuote) {
    reasons.push(`Job total is over the instant-quote limit ($${rules.maxInstantQuote})`);
  }
  if (reasons.length > 0) {
    return fail(
      "AI_QUOTE_NEEDS_REVIEW",
      "This job needs a custom quote from our team before it can be booked. Please send it for review.",
      { reasons },
    );
  }

  if (rules.minPriceFloor > 0 && sentPrice + 0.01 < rules.minPriceFloor) {
    return fail("AI_QUOTE_PRICE", "The booking price is out of date. Please refresh and try again.", {
      minPriceFloor: rules.minPriceFloor,
    });
  }

  // The web price comes from the catalog formula, so it may differ from the
  // AI's own number. Log big gaps so they can be looked at.
  const aiSum = docs.reduce((sum, d) => sum + (toNumber(d.aiQuote) || 0), 0);
  if (aiSum > 0 && sentPrice < aiSum * 0.5) {
    logger.warn("ai_quote.price_far_below_ai", {
      userId: String(userId || ""),
      serviceType,
      sentPrice,
      aiSum,
      ids,
    });
  }

  return { ok: true, ids, aiSum };
}

/** Link the saved AI quotes to the order that used them. */
export async function markAiQuotesUsed(ids, orderId) {
  if (!Array.isArray(ids) || ids.length === 0 || !orderId) return;
  try {
    await AiQuoteAnalysis.updateMany(
      { _id: { $in: ids } },
      { $addToSet: { usedByOrderIds: orderId } },
    );
  } catch (err) {
    logger.error("ai_quote.mark_used_failed", { message: err?.message });
  }
}
