/**
 * Resolve the region-specific slice of a TreeRemovalAdminConfiguration.
 *
 * The admin config stores every region in one document:
 *   height_tiers / dbh_tiers            → arrays of tiers, each with `region`
 *   type_multipliers / access_fees /
 *   hazard_fees                         → arrays of { region, ...values }
 *
 * Pick the customer's region (same rule on frontend and backend):
 *   1. exact "City, State" match   2. state-only region   3. "Global"
 *   4. nothing matched → old behaviour (all tiers, first map entry)
 *
 * Keep in sync with frontend/lib/treeRegionConfig.js.
 */

const norm = (s) =>
  String(s || '')
    .toLowerCase()
    .replace(/\s*,\s*/g, ', ')
    .replace(/\s+/g, ' ')
    .trim();

const stateOf = (s) => {
  const parts = norm(s).split(', ');
  return parts[parts.length - 1] || '';
};

const stripMeta = (entry) => {
  if (!entry || typeof entry !== 'object') return {};
  const { region, _id, id, ...values } = entry;
  return values;
};

/** All region names configured anywhere in the document. */
export function listTreeConfigRegions(config) {
  const names = new Set();
  for (const key of ['height_tiers', 'dbh_tiers', 'type_multipliers', 'access_fees', 'hazard_fees']) {
    const list = config?.[key];
    if (Array.isArray(list)) list.forEach((e) => e?.region && names.add(String(e.region)));
  }
  return [...names];
}

/** Region name from the config that best matches the customer's region label. */
export function pickTreeConfigRegion(config, userRegion) {
  const regions = listTreeConfigRegions(config);
  if (!regions.length) return null;
  const target = norm(userRegion);
  const targetState = stateOf(userRegion);
  if (target && target !== 'global') {
    const exact = regions.find((r) => norm(r) === target);
    if (exact) return exact;
    const byState = regions.find((r) => !norm(r).includes(',') && norm(r) === targetState);
    if (byState) return byState;
  }
  return regions.find((r) => norm(r) === 'global') || null;
}

function pickTiers(list, region) {
  if (!Array.isArray(list)) return [];
  if (!region) return list;
  const own = list.filter((t) => norm(t?.region) === norm(region));
  if (own.length) return own;
  const global = list.filter((t) => norm(t?.region) === 'global');
  return global.length ? global : list;
}

function pickMap(value, region) {
  if (!Array.isArray(value)) return value && typeof value === 'object' ? value : {};
  if (!value.length) return {};
  const own = region ? value.find((e) => norm(e?.region) === norm(region)) : null;
  const global = value.find((e) => norm(e?.region) === 'global');
  return stripMeta(own || global || value[0]);
}

/**
 * Return a copy of the config with tiers filtered to the region and
 * type/access/hazard flattened to plain { key: value } objects.
 */
export function resolveTreeConfigForRegion(config, userRegion) {
  if (!config || typeof config !== 'object') return config;
  const region = pickTreeConfigRegion(config, userRegion);
  return {
    ...config,
    resolved_region: region,
    height_tiers: pickTiers(config.height_tiers, region),
    dbh_tiers: pickTiers(config.dbh_tiers, region),
    type_multipliers: pickMap(config.type_multipliers, region),
    access_fees: pickMap(config.access_fees, region),
    hazard_fees: pickMap(config.hazard_fees, region),
  };
}
