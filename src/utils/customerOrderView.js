import Rating from "../models/Rating.js";

/**
 * Final touches for orders sent to the customer who placed them
 * (GET /order/rentee and GET /order/rentee/order/:id only).
 *
 * - `ownerEarnings` is removed: it is the provider's share after commission
 *   and is not the customer's business. `price` / `amount` / `customerTotal`
 *   stay (they are the customer's total).
 * - `isRatedByMe` says whether this customer really left a rating for the
 *   order (a Rating row by them). `renteeRate` can't be used for that: the
 *   rating prompt (checkRate) sets it as soon as the prompt is shown.
 */
export async function toCustomerOrderView(orders, customerId) {
  const list = Array.isArray(orders) ? orders : [];
  if (!list.length) return list;
  const ids = list.map((o) => o?._id).filter(Boolean);
  let rated = new Set();
  try {
    const rows = await Rating.find({ order: { $in: ids }, user: customerId })
      .select("order")
      .lean();
    rated = new Set(rows.map((r) => String(r.order)));
  } catch {
    // Without the lookup the website falls back to its old flags.
    return list.map(({ ownerEarnings, ...rest }) => rest);
  }
  return list.map((order) => {
    if (!order || typeof order !== "object") return order;
    const { ownerEarnings, ...rest } = order;
    return { ...rest, isRatedByMe: rated.has(String(order._id)) };
  });
}

export async function toCustomerOrderViewOne(order, customerId) {
  if (!order || typeof order !== "object") return order;
  const [one] = await toCustomerOrderView([order], customerId);
  return one;
}
