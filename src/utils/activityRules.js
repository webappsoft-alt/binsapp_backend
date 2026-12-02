/**
 * Maps API writes and socket events to human-readable activity entries.
 *
 * Only the method + path (or socket event name) are used — never request bodies —
 * so the activity log cannot leak passwords, OTP codes, tokens or card data.
 */

/** Paths that are never logged by the HTTP hook (noisy, or logged elsewhere). */
const SKIP_PATHS = [
  /^\/auth\//, // logins are logged by loginSecurity.js with full context
  /^\/user\/latlongs/, // live location pings
  /^\/activity\//, // the activity API itself
  /^\/sms\/status-callback/,
  /^\/admin\/sidebar-counts/,
  /^\/notification\/(read|seen|mark)/i,
  /^\/conversations\/.*\/(read|seen)/i,
  /^\/public\//,
  /^\/sales-agent\//,
  /^\/cenzo\/(contact|inquiry|submit)?$/,
];

/**
 * [methods, path regex, action, category, description]
 * First match wins. `methods` is a string like "POST" or "PUT|PATCH" or "*".
 */
const HTTP_RULES = [
  // Profile & account
  ["PUT|PATCH", /^\/user\/profile/, "profile.update", "profile", "Updated profile details"],
  ["PUT", /^\/user\/status/, "profile.status", "profile", "Changed account status"],
  ["DELETE", /^\/user\/?$/, "account.delete", "profile", "Requested account deletion"],

  // Orders (customer, provider, company)
  ["DELETE", /^\/order\/rentee\/order\//, "order.delete", "order", "Deleted an order"],
  ["PUT", /^\/order\/rentee\/manual-review-request\//, "order.manual_review", "order", "Responded to a special request"],
  ["PUT", /^\/order\/renter\/update\//, "order.update", "order", "Updated an order"],
  ["PUT", /^\/order\/onWay\//, "order.on_way", "order", "Marked an order on the way"],
  ["POST", /^\/order\/ready-to-pickup/, "order.ready_pickup", "order", "Marked an order ready for pickup"],
  ["PUT", /\/swap-request/, "order.swap", "order", "Requested a dumpster swap"],
  ["POST", /^\/order\/renter\/[^/]+\/dispatch-alert/, "order.dispatch_alert", "order", "Sent a dispatch alert to the customer"],
  ["POST", /^\/order\/renter\/[^/]+\/email-invoice/, "invoice.email", "payment", "Emailed an invoice"],
  ["POST", /^\/order\/renter\/[^/]+\/review-request/, "review.request", "review", "Asked a customer for a review"],
  ["POST", /^\/order\/renter\/[^/]+\/surcharge/, "order.surcharge", "payment", "Added a surcharge to an order"],
  ["POST", /^\/order\/renter\/[^/]+\/weight/, "order.weight", "order", "Recorded dumpster weight"],
  ["POST", /^\/order\/renter\/customers-directory\/(add|create)/, "customer.add", "order", "Added a customer"],
  ["POST", /^\/order\/renter\/crm\/send-followup/, "customer.followup", "order", "Sent a customer follow-up"],
  ["POST", /^\/order\/renter\/send-invoice-receipt/, "invoice.receipt", "payment", "Sent an invoice receipt"],
  ["PUT", /^\/order\/admin\/cancel\//, "admin.order_cancel", "admin", "Cancelled an order (admin)"],
  ["PUT", /^\/order\/admin\/refund\//, "admin.order_refund", "admin", "Refunded an order (admin)"],
  ["PUT", /^\/order\/admin\/transfer\//, "admin.order_transfer", "admin", "Transferred an order (admin)"],
  ["DELETE", /^\/order\/admin\/delete\//, "admin.order_delete", "admin", "Deleted an order (admin)"],

  // Payments & invoices
  ["POST", /^\/payment\/topup/, "payment.topup", "payment", "Topped up wallet"],
  ["POST", /^\/payment\/transaction/, "payment.transaction", "payment", "Made a payment"],
  ["POST", /^\/payment\/?$/, "payment.create", "payment", "Started a payment"],
  ["POST", /^\/invoice\/.*\/(send|email)$/, "invoice.send", "payment", "Sent an invoice"],

  // Equipment (dumpsters / bins)
  ["PUT", /^\/bin\/admin\/verify\//, "admin.equipment_verify", "admin", "Reviewed a provider's equipment"],
  ["POST", /^\/bin\/?$/, "equipment.create", "equipment", "Listed new equipment"],
  ["PUT", /^\/bin\//, "equipment.update", "equipment", "Updated equipment"],
  ["DELETE", /^\/bin\//, "equipment.delete", "equipment", "Removed equipment"],

  // Drivers & dispatch
  ["POST", /^\/assign-?order\/operator\/drivers/, "driver.add", "order", "Added a driver"],
  ["DELETE", /^\/assign-?order\/operator\/drivers/, "driver.remove", "order", "Removed a driver"],
  ["POST", /^\/assign-?order\/operator\/assign-driver/, "driver.assign", "order", "Assigned a driver to a job"],
  ["POST", /^\/assign-?order\/operator\/change-driver/, "driver.change", "order", "Changed the driver on a job"],
  ["POST", /^\/assign-?order\/operator\/dispatch/, "order.dispatch", "order", "Dispatched a job"],
  ["POST", /^\/assign-?order\/operator\/send-driver-invite/, "driver.invite", "order", "Sent a driver invite"],
  ["POST", /^\/assign-?order\//, "order.driver_update", "order", "Updated a delivery step"],

  // Company (commercial)
  ["POST", /^\/company\/?$/, "company.apply", "company", "Submitted company application"],
  ["POST", /^\/company\/jobsite/, "jobsite.create", "company", "Added a jobsite"],
  ["PUT", /^\/company\/jobsites\//, "jobsite.update", "company", "Updated a jobsite"],
  ["DELETE", /^\/company\/jobsites\//, "jobsite.delete", "company", "Removed a jobsite"],
  ["POST", /^\/company\/quote/, "quote.request", "order", "Requested a quote"],
  ["POST", /^\/company\/rotations\/batch/, "order.rotation", "order", "Scheduled recurring rotations"],
  ["*", /^\/(company|admin)\/builder-offers/, "offer.update", "order", "Updated a builder offer"],
  ["*", /^\/builder-offers\/[^/]+\/counter/, "offer.counter", "order", "Sent a counter offer"],
  ["*", /^\/builder-offers\/[^/]+\/decline/, "offer.decline", "order", "Declined a builder offer"],
  ["PUT", /^\/company\/[^/]+$/, "company.update", "company", "Updated company profile"],

  // Leads & estimates
  ["POST", /^\/provider-leads\/[^/]+\/estimate/, "estimate.send", "order", "Sent an estimate"],
  ["POST", /^\/provider-leads\/[^/]+\/accept-estimate/, "estimate.accept", "order", "Accepted an estimate"],
  ["POST", /^\/provider-leads\/[^/]+\/decline-estimate/, "estimate.decline", "order", "Declined an estimate"],
  ["POST", /^\/provider-leads\/provider\/manual/, "lead.create_manual", "order", "Added a lead manually"],
  ["POST", /^\/provider-leads\/?$/, "lead.create", "order", "Requested a quote from providers"],
  ["POST", /^\/leads\/demo-request/, "lead.demo", "other", "Requested a demo"],
  ["PUT", /^\/leads\//, "lead.update", "order", "Updated a lead"],

  // Support, reviews, favourites, chat, files
  ["POST", /^\/support\/?$/, "support.create", "support", "Opened a support ticket"],
  ["PUT", /^\/support\/admin\//, "admin.support_update", "admin", "Updated a support ticket"],
  ["DELETE", /^\/support\/admin\//, "admin.support_delete", "admin", "Deleted a support ticket"],
  ["POST", /^\/rating\/?$/, "review.create", "review", "Left a review"],
  ["DELETE", /^\/rating\//, "review.delete", "review", "Deleted a review"],
  ["POST", /^\/favorite/, "favorite.add", "other", "Saved a favourite"],
  ["DELETE", /^\/favorite/, "favorite.remove", "other", "Removed a favourite"],
  ["POST", /^\/(upload-image|image\/upload)/, "file.upload", "other", "Uploaded an image"],
  ["POST", /^\/upload-file/, "file.upload", "other", "Uploaded a file"],
  ["*", /^\/conversations/, "chat.update", "chat", "Updated a conversation"],

  // Growth program
  ["*", /^\/growth\/admin/, "admin.growth", "admin", "Updated the growth program (admin)"],
  ["*", /^\/growth/, "growth.update", "other", "Updated a growth program application"],

  // Admin
  ["PUT", /^\/admin\/update-user\//, "admin.user_update", "admin", "Updated a user's account"],
  ["DELETE", /^\/admin\/delete-user\//, "admin.user_delete", "admin", "Deleted a user"],
  ["POST", /^\/admin\/broadcasts/, "admin.broadcast", "admin", "Sent a broadcast"],
  ["POST", /^\/admin\/send-(notification|push-notification)/, "admin.notify", "admin", "Sent a push notification"],
  ["POST", /^\/admin\/send-email/, "admin.email", "admin", "Sent an email"],
  ["POST", /^\/admin\/sms-logs\/(send|.*\/resend)/, "admin.sms", "admin", "Sent an SMS"],
  ["PUT", /^\/admin\/billing\/[^/]+\/paid/, "admin.billing_paid", "admin", "Marked a bill as paid"],
  ["*", /^\/admin\/company/, "admin.company", "admin", "Updated a company (admin)"],
  ["*", /^\/admin\/leads/, "admin.lead", "admin", "Updated a lead (admin)"],
  ["*", /^\/(dumbster|tier|template)\//, "admin.catalog", "admin", "Updated catalog / pricing"],
  ["*", /^\/(dumbster|tier|template)\/?$/, "admin.catalog", "admin", "Updated catalog / pricing"],
  ["*", /^\/admin\//, "admin.update", "admin", "Made an admin change"],
];

const VERB = { POST: "Created", PUT: "Updated", PATCH: "Updated", DELETE: "Deleted" };

function humanize(segment) {
  return String(segment || "item")
    .replace(/[-_]+/g, " ")
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .toLowerCase();
}

/** Returns null when the path should not be logged. */
export function matchHttpActivity(method, path) {
  const m = String(method || "").toUpperCase();
  const p = String(path || "");
  if (SKIP_PATHS.some((re) => re.test(p))) return null;
  for (const [methods, re, action, category, description] of HTTP_RULES) {
    if ((methods === "*" || methods.split("|").includes(m)) && re.test(p)) {
      return { action, category, description };
    }
  }
  const first = p.split("/").filter(Boolean)[0];
  if (!first) return null;
  return {
    action: `${humanize(first).replace(/\s+/g, "_")}.${m.toLowerCase()}`,
    category: "other",
    description: `${VERB[m] || "Changed"} ${humanize(first)}`,
  };
}

/** Socket events worth recording, keyed by event name. */
const SOCKET_RULES = {
  "send-request-rentee": ["order.create", "order", "Placed a new order request"],
  "send-repeat-request-rentee": ["order.repeat", "order", "Placed a repeat order"],
  "check-service-provider-availability": null,
  "update-request-renter": ["order.respond", "order", "Responded to an order request"],
  "accept-order-rentee": ["order.accept", "order", "Accepted an order offer"],
  "extend-order-renter": ["order.extend", "order", "Extended a rental"],
  "proofofworkdone-order-renter": ["order.proof", "order", "Uploaded proof of work"],
  "dropoff-order-renter": ["order.dropoff", "order", "Marked a dumpster as dropped off"],
  "update-order-renter": ["order.status", "order", "Updated an order status"],
  "cancel-order-rentee": ["order.cancel", "order", "Cancelled an order"],
  "ready-to-pickup": ["order.ready_pickup", "order", "Marked an order ready for pickup"],
  "swap-request": ["order.swap", "order", "Requested a dumpster swap"],
  "record-weight": ["order.weight", "order", "Recorded dumpster weight"],
  reassignOrder: ["admin.order_reassign", "admin", "Reassigned an order to another provider"],
  "admin-manual-review": ["admin.manual_review", "admin", "Reviewed a special request"],
  "analyze-tree-job": ["quote.ai_tree", "order", "Requested an AI tree-removal estimate"],
  "analyze-junk-job": ["quote.ai_junk", "order", "Requested an AI junk-removal estimate"],
  "operator:add-driver": ["driver.add", "order", "Added a driver"],
  "operator:assign-driver": ["driver.assign", "order", "Assigned a driver to a job"],
  "operator:dispatch-job": ["order.dispatch", "order", "Dispatched a job"],
  "operator:change-driver": ["driver.change", "order", "Changed the driver on a job"],
  "builder-offer:accept": ["offer.accept", "order", "Accepted a builder offer"],
  "builder-offer:decline": ["offer.decline", "order", "Declined a builder offer"],
  "send:message": ["chat.send", "chat", "Sent a chat message"],
  "reply:message": ["chat.reply", "chat", "Replied to a chat message"],
  "message:delete": ["chat.delete", "chat", "Deleted a chat message"],
};

export function matchSocketActivity(event) {
  const rule = SOCKET_RULES[event];
  if (!rule) return null;
  const [action, category, description] = rule;
  return { action, category, description };
}

/** Pull the first Mongo id out of a path or payload, for linking the entry to a record. */
export function extractTargetId(pathOrPayload) {
  if (!pathOrPayload) return null;
  if (typeof pathOrPayload === "string") {
    return pathOrPayload.match(/[a-f0-9]{24}/i)?.[0] || null;
  }
  if (typeof pathOrPayload === "object") {
    for (const key of ["orderId", "order_id", "id", "_id", "conversation_id", "conversationId", "offerId", "reviewId"]) {
      const v = pathOrPayload[key];
      if (typeof v === "string" && /^[a-f0-9]{24}$/i.test(v)) return v;
    }
  }
  return null;
}
