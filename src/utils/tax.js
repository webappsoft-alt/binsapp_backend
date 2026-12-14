/**
 * Sales tax by state and charge type (client decision, Dec 12 2026).
 *
 * Tax is charged on a line only when ALL of these are on:
 *   1. IS_TAX_APPLICABLE env switch (safety switch, default false)
 *   2. TaxConfig.enabled (admin master switch, default false)
 *   3. the customer's state is enabled
 *   4. that charge type is enabled for the state
 *   5. the state's collector is "platform" (BINS APP collects via Stripe Tax)
 * Otherwise the tax is 0 and nothing changes for the customer.
 *
 * Amounts in this file are in CENTS.
 */
import Stripe from "stripe";
import config from "../config/env.js";
import logger from "../config/logger.js";
import TaxConfig from "../models/TaxConfig.js";
import { BadRequestError } from "./apiError.js";

const stripe = new Stripe(config.get("stripe.secretKey"));

export const TAX_CHARGE_TYPES = [
  "rental",
  "additional_tons",
  "overage",
  "driveway_protection",
  "cancellation_protection",
];

export const TAX_COLLECTORS = ["platform", "provider"];

export const US_STATES = [
  "AL", "AK", "AZ", "AR", "CA", "CO", "CT", "DE", "DC", "FL", "GA", "HI", "ID", "IL", "IN",
  "IA", "KS", "KY", "LA", "ME", "MD", "MA", "MI", "MN", "MS", "MO", "MT", "NE", "NV", "NH",
  "NJ", "NM", "NY", "NC", "ND", "OH", "OK", "OR", "PA", "RI", "SC", "SD", "TN", "TX", "UT",
  "VT", "VA", "WA", "WV", "WI", "WY",
];

const envSwitchOn = () => Boolean(config.get("isTaxApplicable"));

function normalizeState(raw = {}) {
  const charges = {};
  for (const type of TAX_CHARGE_TYPES) charges[type] = raw?.charges?.[type] === true;
  return {
    enabled: raw?.enabled === true,
    collector: TAX_COLLECTORS.includes(raw?.collector) ? raw.collector : "platform",
    charges,
    note: typeof raw?.note === "string" ? raw.note.slice(0, 500) : "",
  };
}

function normalizeConfig(doc) {
  const states = {};
  for (const [code, value] of Object.entries(doc?.states || {})) {
    if (US_STATES.includes(code)) states[code] = normalizeState(value);
  }
  return {
    enabled: doc?.enabled === true,
    envSwitchOn: envSwitchOn(),
    states,
    updatedAt: doc?.updatedAt || null,
  };
}

export async function getTaxConfig() {
  const doc = await TaxConfig.findOne({ key: "default" }).lean();
  return normalizeConfig(doc);
}

/**
 * Save admin settings. A state can't be switched on with collector
 * "provider" yet: the tax would be taken from the customer but there is no
 * payout of provider-collected tax, so it would stay with BINS APP.
 */
export async function updateTaxConfig(payload = {}, adminId = null) {
  const current = await getTaxConfig();
  const next = {
    enabled: payload.enabled != null ? payload.enabled === true : current.enabled,
    states: { ...current.states },
  };
  if (payload.states && typeof payload.states === "object") {
    for (const [code, value] of Object.entries(payload.states)) {
      if (!US_STATES.includes(code)) throw new BadRequestError(`Unknown state: ${code}`);
      if (value === null) {
        delete next.states[code];
        continue;
      }
      next.states[code] = normalizeState({ ...next.states[code], ...value });
    }
  }
  for (const [code, st] of Object.entries(next.states)) {
    if (st.enabled && st.collector === "provider") {
      throw new BadRequestError(
        `${code}: provider-collected tax can't be switched on yet (payout of tax to providers is not built). Keep the state off, or set the collector to BINS APP.`,
      );
    }
  }
  await TaxConfig.findOneAndUpdate(
    { key: "default" },
    { $set: { enabled: next.enabled, states: next.states, updatedBy: adminId } },
    { upsert: true, new: true },
  );
  return getTaxConfig();
}

/** Two-letter state from a US address string ("..., Orlando, FL 32801, USA"). */
export function stateFromAddress(address) {
  const text = String(address || "");
  const m = text.match(/,\s*([A-Z]{2})\s+\d{5}(?:-\d{4})?\b/);
  return m && US_STATES.includes(m[1]) ? m[1] : "";
}

/** ZIP from a US address string. */
export function zipFromAddress(address) {
  const m = String(address || "").match(/\b(\d{5})(?:-\d{4})?\b(?!.*\b\d{5}\b)/);
  return m ? m[1] : "";
}

const zero = (lines, extra = {}) => ({
  totalTax: 0,
  collector: null,
  state: extra.state || "",
  calculationId: "",
  lines: lines.map((l) => ({ type: l.type, amount: Math.max(0, Math.round(l.amount || 0)), tax: 0 })),
  ...extra,
});

/**
 * Tax for a set of charge lines.
 *   address: { line1, city, state, zip, country } (as sent at checkout)
 *   lines:   [{ type: one of TAX_CHARGE_TYPES, amount: cents }]
 * Returns { totalTax, collector, state, calculationId, lines:[{type, amount, tax}] }.
 * Throws BadRequestError if tax is switched on for this state but Stripe
 * can't calculate it (so a booking is never silently under-taxed).
 */
export async function computeTax({ address = {}, lines = [] }) {
  const state = String(address?.state || "").trim().toUpperCase();
  const clean = lines
    .filter((l) => TAX_CHARGE_TYPES.includes(l.type))
    .map((l) => ({ type: l.type, amount: Math.max(0, Math.round(Number(l.amount) || 0)) }));

  if (!envSwitchOn()) return zero(clean, { state });
  const cfg = await getTaxConfig();
  const st = cfg.states[state];
  if (!cfg.enabled || !st?.enabled || st.collector !== "platform") return zero(clean, { state });

  const taxable = clean.filter((l) => l.amount > 0 && st.charges[l.type]);
  if (!taxable.length) return zero(clean, { state, collector: "platform" });

  let calculation;
  try {
    calculation = await stripe.tax.calculations.create({
      currency: "usd",
      line_items: taxable.map((l) => ({ amount: l.amount, reference: l.type, tax_behavior: "exclusive" })),
      customer_details: {
        address: {
          line1: address.line1 || "",
          city: address.city || "",
          state,
          postal_code: address.zip || address.postal_code || "",
          country: address.country || "US",
        },
        address_source: "shipping",
      },
      expand: ["line_items"],
    });
  } catch (error) {
    logger.error("tax calculation failed", { state, error: error.message });
    throw new BadRequestError("Sales tax could not be calculated for this address. Please check the address and try again.");
  }

  const byRef = {};
  for (const li of calculation?.line_items?.data || []) {
    byRef[li.reference] = Number(li.amount_tax) || 0;
  }
  return {
    totalTax: Number(calculation.tax_amount_exclusive) || 0,
    collector: "platform",
    state,
    calculationId: calculation.id || "",
    lines: clean.map((l) => ({ ...l, tax: taxable.some((t) => t.type === l.type) ? byRef[l.type] || 0 : 0 })),
  };
}

/** Compact breakdown for Stripe metadata (500-char limit per value). */
export function taxBreakdownMeta(result) {
  return JSON.stringify(
    (result?.lines || []).filter((l) => l.tax > 0).map((l) => [l.type, l.amount, l.tax]),
  ).slice(0, 490);
}
