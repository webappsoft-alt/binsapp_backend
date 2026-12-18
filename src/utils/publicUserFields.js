/**
 * What of a User record may go to *another* party (driver, customer, provider,
 * chat participant). Never the whole document: it carries Stripe ids, card
 * prefs, EIN, balances, insurance file, login security, etc.
 *
 * Fields were picked by reading what the website / mobile app / driver portal
 * actually read from these payloads (2026-12-18, see WORKLOG).
 */

/** Customer as seen by a driver. */
export const DRIVER_CUSTOMER_FIELDS = "name phone email profilePicture image role";
/** Provider as seen by its driver. */
export const DRIVER_PROVIDER_FIELDS = "name comp_name phone email profilePicture";
/** Provider as seen by a customer. */
export const PROVIDER_PUBLIC_FIELDS =
  "name comp_name legal_business_name phone email profilePicture rating total_reviews";
/** Customer as seen by a provider. */
export const CUSTOMER_PUBLIC_FIELDS = "name comp_name phone email profilePicture image role";
/** Chat message sender as seen by the other participants. */
export const CHAT_SENDER_FIELDS = "name comp_name profilePicture image role";

function isBareId(value) {
  // ObjectId (bson) or anything that is not a populated object.
  return Boolean(value?._bsontype) || typeof value?.toHexString === "function";
}

/** Keep only `fields` (+ `_id`) of a populated user. Ids / strings / null pass through. */
export function pickUserFields(user, fields) {
  if (!user || typeof user !== "object") return user;
  if (isBareId(user)) return user;
  const src = typeof user.toObject === "function" ? user.toObject() : user;
  const out = { _id: src._id };
  for (const f of fields.split(" ")) {
    if (src[f] !== undefined) out[f] = src[f];
  }
  return out;
}

function withTrimmed(payload, trims) {
  if (!payload || typeof payload !== "object") return payload;
  const out = { ...payload };
  for (const [key, fields] of trims) {
    if (key in out) out[key] = pickUserFields(out[key], fields);
  }
  return out;
}

/** Order (already role-priced) going to a driver: trim customer and provider. */
export function driverSafeOrder(payload) {
  return withTrimmed(payload, [
    ["user", DRIVER_CUSTOMER_FIELDS],
    ["to_id", DRIVER_PROVIDER_FIELDS],
  ]);
}

/** Order going to the customer: they keep their own `user`, the provider is trimmed. */
export function forCustomerSocket(payload) {
  return withTrimmed(payload, [["to_id", PROVIDER_PUBLIC_FIELDS]]);
}

/** Order going to the provider: they keep their own `to_id`, the customer is trimmed. */
export function forProviderSocket(payload) {
  return withTrimmed(payload, [["user", CUSTOMER_PUBLIC_FIELDS]]);
}

/**
 * Order snapshot kept in OrderTimeline.orderDeatil (read by both sides):
 * both parties trimmed. Handles the `{ findorder: order }` wrapper too.
 */
export function trimOrderSnapshot(snapshot) {
  if (!snapshot || typeof snapshot !== "object" || isBareId(snapshot)) return snapshot;
  const plain =
    typeof snapshot.toObject === "function"
      ? snapshot.toObject({ flattenMaps: true })
      : snapshot;
  const trimmed = withTrimmed(plain, [
    ["user", CUSTOMER_PUBLIC_FIELDS],
    ["to_id", PROVIDER_PUBLIC_FIELDS],
  ]);
  if (trimmed.findorder && typeof trimmed.findorder === "object") {
    trimmed.findorder = trimOrderSnapshot(trimmed.findorder);
  }
  return trimmed;
}
