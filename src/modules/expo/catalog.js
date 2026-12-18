/**
 * BINS APP Expo — what can be bought online, and for how much.
 * Prices in whole US dollars. The server always prices a purchase from this
 * file; the browser never sends an amount.
 *
 * Two price phases: "early_bird" (now) and "standard" (after the national
 * marketing campaign starts — switched in admin). An item with no price for
 * the current phase can't be bought online (buyer is asked to contact us).
 *
 * Dec 18 2026 (client correction): the booth prices we showed as "regular"
 * are the VIP pre-national-launch prices and must NOT be discounted again.
 * Both phases charge the VIP price until the national schedule is approved.
 * `national` = the PROPOSED national rate — internal only, never sent to the
 * website and never advertised as a regular price or a saving.
 */

export const EXPO_EVENT_NAME = "BINS APP Expo — Orlando, March 6, 2027";

/** Numbered booths on the floor plan (must match the website's plan). */
export const BOOTH_CATEGORIES = {
  standard: { label: "Standard Booth", size: "10×10", prefix: "B", count: 72, early_bird: 1750, standard: 1750, national: 2500 },
  premium: { label: "Premium Booth", size: "10×20", prefix: "P", count: 16, early_bird: 2750, standard: 2750, national: 3750 },
  manufacturer: { label: "Featured Manufacturer Showcase", size: "20×20", prefix: "M", count: 10, early_bird: 5500, standard: 5500, national: 7500 },
  equipment: { label: "Premium Equipment Showcase Sponsorship", size: "Venue footprint pending confirmation", prefix: "E", count: 6, early_bird: null, standard: null },
  // Client email (final): PS1–PS6 are 10×20 Portable Sanitation booths.
  sanitation: { label: "Portable Sanitation Booth", size: "10×20", prefix: "PS", count: 6, early_bird: 2750, standard: 2750, national: 3750 },
};

export const EQUIPMENT_SPOTS = {
  E1: { label: "Premier Equipment Showcase", size: "Venue footprint pending confirmation", early_bird: 15000, standard: 15000, national: 20000 },
  E2: { label: "Premier Equipment Showcase", size: "Venue footprint pending confirmation", early_bird: 15000, standard: 15000, national: 20000 },
  E3: { label: "Featured Equipment Sponsor", size: "Venue footprint pending confirmation", early_bird: 10000, standard: 10000, national: 15000 },
  E4: { label: "Featured Equipment Sponsor", size: "Venue footprint pending confirmation", early_bird: 10000, standard: 10000, national: 15000 },
  E5: { label: "Equipment Showcase Partner", size: "Venue footprint pending confirmation", early_bird: 7500, standard: 7500, national: 10000 },
  E6: { label: "Equipment Showcase Partner", size: "Venue footprint pending confirmation", early_bird: 7500, standard: 7500, national: 10000 },
};

/**
 * Sponsorship packages — proposed corporate pricing (same price in both
 * phases), except the Pavilion which has founding / regular rates.
 * Client (Dec 18 2026): sponsorship rates stay unchanged until a separate
 * sponsorship schedule is approved.
 * - limit: fixed number that can be sold (Title 1, Platinum 2, Pavilion 1)
 * - adjustable: quantity is set by admin (ExpoConfig.sponsorLimits); null there
 *   = only limited by the booths it needs
 * - boothCategory: the package includes one booth of this type, which the
 *   sponsor picks and which is taken out of booth inventory.
 */
export const SPONSOR_PACKAGES = {
  title: { label: "Presenting Title Sponsor", early_bird: 50000, standard: 50000, limit: 1, area: "Exclusive presenting-stage branding with BINS APP LIVE" },
  platinum: { label: "Platinum Sponsor", early_bird: 25000, standard: 25000, limit: 2, area: "Premium feature showcase and enhanced event visibility" },
  gold: { label: "Gold Sponsor", early_bird: 15000, standard: 15000, limit: null, adjustable: true, boothCategory: "manufacturer", area: "20×20 manufacturer showcase (M1–M10)" },
  supporting: { label: "Supporting Sponsor", early_bird: 7500, standard: 7500, limit: null, adjustable: true, boothCategory: "premium", area: "10×20 premium booth (P1–P16)" },
  pavilion: { label: "Portable Sanitation Pavilion Naming Sponsor", early_bird: 10000, standard: 15000, limit: 1, area: "Pavilion naming rights + promotional benefits" },
};

/** How many of a package can be sold right now (admin-set for adjustable ones). */
export function sponsorLimit(key, cfg) {
  const p = SPONSOR_PACKAGES[key];
  if (!p) return null;
  if (!p.adjustable) return p.limit ?? null;
  const v = cfg?.sponsorLimits?.[key];
  return v == null ? null : Math.max(0, Number(v));
}

/** Sponsorships at or above this get ACH bank transfer as an option. */
export const ACH_MIN_DOLLARS = 7500;

const PREFIXES = Object.entries(BOOTH_CATEGORIES)
  .map(([key, c]) => ({ key, ...c }))
  .sort((a, b) => b.prefix.length - a.prefix.length); // "PS" before "P"

/** "P12" → { id:"P12", category:"premium", ... } or null if not a real booth. */
export function parseBoothId(raw) {
  const id = String(raw || "").trim().toUpperCase();
  for (const c of PREFIXES) {
    if (!id.startsWith(c.prefix)) continue;
    const n = id.slice(c.prefix.length);
    if (!/^\d+$/.test(n)) continue;
    const num = Number(n);
    if (num >= 1 && num <= c.count) {
      const booth = { id: `${c.prefix}${num}`, category: c.key, ...BOOTH_CATEGORIES[c.key] };
      return c.key === "equipment" ? { ...booth, ...EQUIPMENT_SPOTS[booth.id] } : booth;
    }
  }
  return null;
}

export function priceFor(item, phase) {
  const v = item?.[phase === "standard" ? "standard" : "early_bird"];
  return v == null ? null : Number(v);
}

/** Public catalog for the website. */
export const EARLY_BIRD_DEFAULTS = {
  headline: "Exclusive VIP pre-national-launch pricing",
  subline: "A personal invitation to become one of our founding exhibitors and sponsors, before our national marketing campaign begins.",
};

/**
 * The price phase actually charged right now. Early-bird only while the admin
 * has it enabled, the manual phase is early_bird, and the deadline (if set)
 * has not passed — so the switch to regular prices is automatic.
 */
export function effectivePhase(cfg, now = new Date()) {
  if (!cfg || cfg.pricePhase === "standard") return "standard";
  const eb = cfg.earlyBird || {};
  if (eb.enabled === false) return "standard";
  if (eb.endsAt && new Date(eb.endsAt) <= now) return "standard";
  return "early_bird";
}

/** Early-bird promo info for the website (banner, savings, countdown). */
export function earlyBirdInfo(cfg, now = new Date()) {
  const eb = cfg?.earlyBird || {};
  const active = effectivePhase(cfg, now) === "early_bird";
  return {
    active,
    endsAt: active && eb.endsAt ? new Date(eb.endsAt).toISOString() : null,
    headline: eb.headline || EARLY_BIRD_DEFAULTS.headline,
    subline: eb.subline || EARLY_BIRD_DEFAULTS.subline,
  };
}

export function publicCatalog(phase, cfg) {
  return {
    phase,
    booths: Object.fromEntries(
      Object.entries(BOOTH_CATEGORIES).map(([k, c]) => [
        k,
        {
          label: c.label,
          size: c.size,
          prefix: c.prefix,
          count: c.count,
          earlyBird: c.early_bird,
          standard: c.standard,
          price: priceFor(c, phase),
          ...(k === "equipment"
            ? {
                salesEnabled: cfg?.equipmentSalesEnabled === true,
                spots: Object.fromEntries(
                  Object.entries(EQUIPMENT_SPOTS).map(([id, spot]) => [
                    id,
                    { label: spot.label, size: spot.size, earlyBird: spot.early_bird, standard: spot.standard, price: priceFor(spot, phase) },
                  ]),
                ),
              }
            : {}),
        },
      ]),
    ),
    sponsors: Object.fromEntries(
      Object.entries(SPONSOR_PACKAGES).map(([k, p]) => [
        k,
        { label: p.label, earlyBird: p.early_bird, standard: p.standard, price: priceFor(p, phase), limit: sponsorLimit(k, cfg), boothCategory: p.boothCategory || null, area: p.area },
      ]),
    ),
  };
}
