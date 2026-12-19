import crypto from "crypto";
import ExpoBooking from "../../models/ExpoBooking.js";
import ExpoConfig from "../../models/ExpoConfig.js";
import config from "../../config/env.js";
import logger from "../../config/logger.js";
import { stripeClient as stripe } from "../../utils/paymentHold.js";
import { sendAdminEmailToUser } from "../../utils/emailservice.js";
import { BadRequestError, ConflictError, NotFoundError } from "../../utils/apiError.js";
import {
  ACH_MIN_DOLLARS,
  BOOTH_CATEGORIES,
  EXPO_EVENT_NAME,
  SPONSOR_PACKAGES,
  parseBoothId,
  priceFor,
  publicCatalog,
  sponsorLimit,
  effectivePhase,
  earlyBirdInfo,
} from "./catalog.js";
import { publicRegistration, track } from "./registrations.js";
import { notifyExpoAdmins } from "./adminAlerts.js";
import { smsCustomer } from "./sms.js";

/** Stripe Checkout sessions last at least 30 min; the hold matches it. */
const HOLD_MINUTES = 30;
const DUPLICATE_KEY = 11000;

const money = (n) => `$${Number(n || 0).toLocaleString("en-US")}`;
const newReference = () => `EXPO-${crypto.randomBytes(4).toString("hex").toUpperCase().slice(0, 7)}`;

function frontendBase() {
  return String(config.get("redirectFrontendUrl") || "https://binsapp.ai").replace(/\/+$/, "");
}

async function getConfig() {
  return ExpoConfig.findOneAndUpdate(
    { key: "default" },
    { $setOnInsert: { key: "default" } },
    { upsert: true, new: true, setDefaultsOnInsert: true },
  ).lean();
}

/** Release holds whose time ran out (so the booth shows as available again). */
async function releaseExpiredHolds() {
  const stale = await ExpoBooking.find(
    { active: true, status: "hold", holdExpiresAt: { $lt: new Date() } },
    { _id: 1, stripeSessionId: 1 },
  ).lean();
  if (!stale.length) return 0;
  await ExpoBooking.updateMany(
    { _id: { $in: stale.map((b) => b._id) }, status: "hold" },
    { $set: { status: "expired", active: false } },
  );
  for (const b of stale) {
    if (b.stripeSessionId) stripe.checkout.sessions.expire(b.stripeSessionId).catch(() => {});
  }
  return stale.length;
}

/**
 * PS1–PS6 are listed as "Locations Pending Venue Confirmation" (client, Dec 16 2026):
 * nobody can reserve them — online or by admin — until the admin opens
 * Portable Sanitation sales after the venue confirms the Pavilion space.
 */
function assertSanitationOpen(booth, cfg) {
  if (booth?.category === "sanitation" && cfg.sanitationSalesEnabled !== true) {
    throw new BadRequestError("PS1–PS6 locations are pending venue confirmation. Reservations open once the Portable Sanitation Pavilion layout is final.");
  }
}

class ExpoService {
  async catalog() {
    const cfg = await getConfig();
    return {
      ...publicCatalog(effectivePhase(cfg), cfg),
      earlyBird: earlyBirdInfo(cfg),
      checkoutEnabled: cfg.checkoutEnabled,
      equipmentSalesEnabled: cfg.equipmentSalesEnabled === true,
      sanitationSalesEnabled: cfg.sanitationSalesEnabled === true,
      holdMinutes: HOLD_MINUTES,
      registration: publicRegistration(cfg),
    };
  }

  /**
   * Live status of every booth + sold-out sponsorships, for the floor plan.
   * A PAID booking shows its logo + company name right away (client
   * 2026-12-19) unless the buyer opted out or an admin hid it. Holds and
   * unpaid invoices never show a name.
   */
  async inventory() {
    await releaseExpiredHolds();
    const cfg = await getConfig();
    const active = await ExpoBooking.find(
      { active: true },
      { inventoryKeys: 1, status: 1, company: 1, showPublicly: 1, publicApproved: 1, kind: 1, sponsorPackage: 1, paidAt: 1 },
    ).lean();

    const booths = {};
    const sponsorsTaken = {};
    /** Paid sponsorships with no booth (Title, Platinum…), oldest first, for their map spots. */
    const sponsorBrands = {};
    active.sort((a, b) => new Date(a.paidAt || 0) - new Date(b.paidAt || 0));
    for (const b of active) {
      const secured = b.status === "paid";
      const shown = secured && b.showPublicly && b.publicApproved !== false;
      const name = shown ? b.company?.name || null : null;
      const logo = shown ? b.company?.logoUrl || null : null;
      let hasBooth = false;
      for (const key of b.inventoryKeys) {
        if (key.startsWith("booth:")) {
          hasBooth = true;
          // hold / processing / invoiced all show as "on hold" — never as secured.
          booths[key.slice(6)] = { status: secured ? "secured" : "hold", company: name, logo, sponsor: b.kind === "sponsor" ? b.sponsorPackage : null };
        } else if (key.startsWith("sponsor:")) {
          const pkg = key.slice(8).split("#")[0];
          sponsorsTaken[pkg] = (sponsorsTaken[pkg] || 0) + 1;
        }
      }
      if (b.kind === "sponsor" && !hasBooth && secured && b.sponsorPackage) {
        (sponsorBrands[b.sponsorPackage] ||= []).push({ company: name, logo });
      }
    }
    const sponsors = Object.fromEntries(
      Object.entries(SPONSOR_PACKAGES).map(([k, p]) => {
        const taken = sponsorsTaken[k] || 0;
        const limit = sponsorLimit(k, cfg);
        let available = limit == null ? null : Math.max(0, limit - taken);
        if (p.boothCategory) {
          const free = BOOTH_CATEGORIES[p.boothCategory].count -
            Object.keys(booths).filter((id) => parseBoothId(id)?.category === p.boothCategory).length;
          available = available == null ? free : Math.min(available, free);
        }
        return [k, { limit, taken, available, soldOut: available === 0 }];
      }),
    );
    return { booths, sponsors, sponsorBrands, updatedAt: new Date() };
  }

  /**
   * Start a purchase: hold the item(s), then open a Stripe Checkout page.
   * Returns the Stripe URL to send the buyer to.
   */
  async startCheckout(input) {
    const cfg = await getConfig();
    if (!cfg.checkoutEnabled) throw new BadRequestError("Online checkout is paused. Please contact us to reserve.");
    const phase = effectivePhase(cfg); // early-bird deadline is enforced here too

    // ---- what is being bought, and its price (server-side only)
    let label;
    let amount;
    let booth = null;
    let sponsorKey = null;
    if (input.kind === "booth") {
      booth = parseBoothId(input.boothId);
      if (!booth) throw new BadRequestError("Unknown booth.");
      if (booth.category === "equipment" && cfg.equipmentSalesEnabled !== true) {
        throw new BadRequestError("Equipment showcase reservations are not open while venue placement and capacity are being confirmed. Please submit an inquiry.");
      }
      assertSanitationOpen(booth, cfg);
      amount = priceFor(booth, phase);
      label = `${booth.label} ${booth.id}`;
    } else if (input.kind === "sponsor") {
      sponsorKey = String(input.sponsorPackage || "");
      const pkg = SPONSOR_PACKAGES[sponsorKey];
      if (!pkg) throw new BadRequestError("Unknown sponsorship package.");
      amount = priceFor(pkg, phase);
      label = pkg.label;
      if (pkg.boothCategory) {
        booth = parseBoothId(input.boothId);
        if (!booth || booth.category !== pkg.boothCategory) {
          const c = BOOTH_CATEGORIES[pkg.boothCategory];
          throw new BadRequestError(`Pick your included ${c.label} (${c.prefix}1–${c.prefix}${c.count}).`);
        }
        assertSanitationOpen(booth, cfg);
        label = `${pkg.label} + ${booth.label} ${booth.id}`;
      }
    } else {
      throw new BadRequestError("Choose a booth or a sponsorship.");
    }
    if (!(amount > 0)) {
      throw new BadRequestError("This option's price is being finalised. Please contact us to reserve it.");
    }

    // ---- hold inventory (unique index makes this race-safe)
    await releaseExpiredHolds();
    const baseKeys = booth ? [`booth:${booth.id}`] : [];
    const slots = sponsorSlots(sponsorKey, cfg);
    if (!slots.length) throw new ConflictError(`${label} is sold out.`);

    let booking = null;
    let lastErr = null;
    for (const slot of slots) {
      try {
        booking = await ExpoBooking.create({
          reference: newReference(),
          kind: input.kind,
          sponsorPackage: sponsorKey,
          boothId: booth?.id || null,
          boothCategory: booth?.category || null,
          label,
          inventoryKeys: slot ? [...baseKeys, slot] : baseKeys,
          active: true,
          status: "hold",
          holdExpiresAt: new Date(Date.now() + (HOLD_MINUTES + 2) * 60000),
          pricePhase: phase,
          amount,
          company: {
            name: input.companyName,
            contactName: input.contactName,
            email: input.email,
            phone: input.phone || "",
            website: input.website || "",
            industry: input.industry || "",
            notes: input.notes || "",
            logoUrl: input.logoUrl || "",
          },
          showPublicly: Boolean(input.showPublicly),
          publicApproved: true,
          tracking: { source: input.source || "", utm: input.utm || {} },
        });
        break;
      } catch (err) {
        if (err?.code !== DUPLICATE_KEY) throw err;
        lastErr = err;
      }
    }
    if (!booking) {
      logger.info("expo.checkout.unavailable", { label, err: lastErr?.message });
      throw new ConflictError(
        booth
          ? `${booth.id} was just reserved by someone else. Please pick another location.`
          : `${label} is no longer available.`,
      );
    }

    // ---- Stripe Checkout
    try {
      const base = frontendBase();
      const params = {
        mode: "payment",
        customer_email: booking.company.email,
        client_reference_id: booking.reference,
        line_items: [
          {
            quantity: 1,
            price_data: {
              currency: "usd",
              unit_amount: Math.round(amount * 100),
              product_data: {
                name: `${label} — ${EXPO_EVENT_NAME}`,
                description: `${phase === "standard" ? "Standard" : "Early-bird"} price · Ref ${booking.reference}`,
              },
            },
          },
        ],
        payment_method_types: ["card"],
        // Expo is priced and invoiced in USD — no local-currency conversion.
        adaptive_pricing: { enabled: false },
        expires_at: Math.floor(Date.now() / 1000) + HOLD_MINUTES * 60,
        success_url: `${base}/expo/booking?ref=${booking.reference}&session_id={CHECKOUT_SESSION_ID}`,
        cancel_url: `${base}/expo/booking?ref=${booking.reference}&cancelled=1`,
        metadata: { flow: "expo", bookingId: String(booking._id), reference: booking.reference },
        payment_intent_data: {
          description: `BINS APP Expo · ${label} · ${booking.reference}`,
          metadata: { flow: "expo", bookingId: String(booking._id), reference: booking.reference },
        },
      };
      // Try the richest set first and fall back if the Stripe account has a
      // method turned off: Link (+ US bank transfer on large sponsorships),
      // then card + Link, then card only.
      const methodSets = [];
      if (booking.kind === "sponsor" && amount >= ACH_MIN_DOLLARS) methodSets.push(["card", "link", "us_bank_account"]);
      methodSets.push(["card", "link"]);
      let session;
      for (const types of methodSets) {
        try {
          session = await stripe.checkout.sessions.create({ ...params, payment_method_types: types });
          break;
        } catch (methodErr) {
          logger.warn("expo.checkout.method_unavailable", { types: types.join(","), message: methodErr.message });
        }
      }
      if (!session) session = await stripe.checkout.sessions.create(params);

      booking.stripeSessionId = session.id;
      await booking.save();
      return { reference: booking.reference, url: session.url, holdMinutes: HOLD_MINUTES };
    } catch (err) {
      await ExpoBooking.updateOne({ _id: booking._id }, { $set: { status: "failed", active: false } });
      logger.error("expo.checkout.stripe_failed", { message: err.message });
      throw new BadRequestError("Could not open secure checkout. Please try again.");
    }
  }

  /**
   * Bring a booking up to date with its Stripe Checkout session. Used by the
   * webhook AND when the buyer lands back on our site — safe to call twice.
   */
  async syncFromSession(session) {
    if (!session?.id || session.metadata?.flow !== "expo") return null;
    const booking = await ExpoBooking.findOne({ stripeSessionId: session.id });
    if (!booking) return null;

    const piId = typeof session.payment_intent === "string" ? session.payment_intent : session.payment_intent?.id;
    if (piId) booking.stripePaymentIntentId = piId;

    if (session.status === "expired") {
      if (booking.status === "hold") {
        booking.status = "expired";
        booking.active = false;
      }
      await booking.save();
      return booking;
    }
    if (session.status !== "complete") return booking;

    const previousStatus = booking.status;
    if (session.payment_status === "paid") {
      if (booking.status === "paid" || booking.status === "needs_review") return booking;
      booking.status = "paid";
      booking.paidAt = booking.paidAt || new Date();
    } else if (["hold", "expired"].includes(booking.status)) {
      // Bank transfer started; keep the item reserved until the bank confirms.
      booking.status = "processing";
      booking.holdExpiresAt = null;
    } else {
      return booking;
    }

    // If the hold had lapsed, try to take the item back.
    booking.active = true;
    try {
      await booking.save();
    } catch (err) {
      if (err?.code !== DUPLICATE_KEY) throw err;
      await ExpoBooking.updateOne(
        { _id: booking._id },
        { $set: { status: "needs_review", active: false, paidAt: booking.paidAt, adminNotes: "Paid after the hold expired and the item was taken by another buyer — refund or reassign." } },
      );
      logger.error("expo.booking.paid_but_taken", { reference: booking.reference });
      notifyExpoAdmins({
        kind: "expo_booking_review",
        path: "/expo-bookings",
        refId: booking.reference,
        title: "Expo booking needs review — paid but location taken",
        description: `${booking.company?.name} paid ${money(booking.amount)} for ${booking.label} after their hold expired and it was taken. Refund or reassign · ${booking.reference}`,
      });
      smsCustomer({
        phone: booking.company?.phone,
        kind: "expo_booking_review",
        refId: booking.reference,
        body: `BINS APP Expo 2027: We received your payment for ${booking.reference}, but that location was taken meanwhile. Our team will contact you to pick another spot or refund. Please don't pay again.`,
      });
      const needsReview = await ExpoBooking.findById(booking._id);
      this.sendTeamBookingEmail(needsReview, { needsReview: true });
      await this.sendBookingStatusNotice(needsReview, {
        subject: `Action needed for your Expo booking — ${booking.reference}`,
        title: "We received your payment, but need to review your booking",
        message: "Your payment was received, but the selected location was no longer available when it completed. Our team will contact you to arrange another location or a refund. Please don’t make another payment for this booking.",
      }).catch((emailErr) =>
        logger.warn("expo.booking_review_email_failed", { reference: booking.reference, err: emailErr?.message }),
      );
      return needsReview;
    }

    if (booking.status === "paid") await this.sendConfirmation(booking);
    else if (booking.status === "processing" && previousStatus !== "processing") {
      await this.sendBookingStatusNotice(booking, {
        subject: `Expo bank payment processing — ${booking.reference}`,
        title: "Your Expo bank payment is processing",
        message: "We received your bank payment request. Your booking is being held while the bank confirms the payment. We’ll email you again when it’s confirmed.",
      }).catch((err) =>
        logger.warn("expo.processing_email_failed", { reference: booking.reference, err: err?.message }),
      );
      notifyExpoAdmins({
        kind: "expo_booking_processing",
        path: "/expo-bookings",
        refId: booking.reference,
        title: "Expo bank payment started",
        description: `${booking.company?.name} is paying ${money(booking.amount)} by bank (ACH) for ${booking.label}. Held until the bank confirms · ${booking.reference}`,
      });
    }
    return booking;
  }

  /** Mark a bank payment failed and free the item. */
  async markFailedFromSession(session) {
    const booking = await ExpoBooking.findOne({ stripeSessionId: session.id });
    if (!booking || !["hold", "processing"].includes(booking.status)) return booking;
    booking.status = "failed";
    booking.active = false;
    await booking.save();
    await this.sendBookingStatusNotice(booking, {
      subject: `Expo payment not completed — ${booking.reference}`,
      title: "Your Expo payment wasn’t completed",
      message: `We couldn’t complete the payment for this booking, so the location is no longer being held. You can try again on the <a href="${escapeHtml(frontendBase())}/expo">Expo page</a> or contact our team for help.`,
    }).catch((err) =>
      logger.warn("expo.payment_failed_email_failed", { reference: booking.reference, err: err?.message }),
    );
    return booking;
  }

  /** Stripe webhook entry point (checkout.session.* events). */
  async handleStripeEvent(event) {
    const session = event.data?.object;
    if (session?.metadata?.flow !== "expo") return { handled: false, reason: "not_expo" };
    if (event.type === "checkout.session.async_payment_failed") {
      await this.markFailedFromSession(session);
    } else {
      await this.syncFromSession(session);
    }
    return { handled: true };
  }

  /** Status page after Stripe sends the buyer back. */
  async bookingStatus(reference, sessionId) {
    const booking = await ExpoBooking.findOne({ reference: String(reference || "") });
    if (!booking) throw new NotFoundError("Booking not found.");
    // Only someone holding the Stripe session id (from the redirect) sees details.
    if (!sessionId || booking.stripeSessionId !== sessionId) throw new NotFoundError("Booking not found.");
    if (["hold", "processing"].includes(booking.status)) {
      const session = await stripe.checkout.sessions.retrieve(sessionId);
      await this.syncFromSession(session);
    }
    const fresh = await ExpoBooking.findById(booking._id).lean();
    return {
      reference: fresh.reference,
      status: fresh.status,
      label: fresh.label,
      boothId: fresh.boothId,
      amount: fresh.amount,
      pricePhase: fresh.pricePhase,
      companyName: fresh.company?.name,
      email: fresh.company?.email,
      paidAt: fresh.paidAt,
    };
  }

  /** Buyer pressed "back" on Stripe: free the item right away. */
  async cancelHold(reference) {
    const booking = await ExpoBooking.findOne({ reference: String(reference || ""), status: "hold" });
    if (!booking) return { released: false };
    if (booking.stripeSessionId) {
      const session = await stripe.checkout.sessions.retrieve(booking.stripeSessionId).catch(() => null);
      if (session?.status === "complete") {
        await this.syncFromSession(session);
        return { released: false };
      }
      if (session?.status === "open") await stripe.checkout.sessions.expire(booking.stripeSessionId).catch(() => {});
    }
    await ExpoBooking.updateOne({ _id: booking._id, status: "hold" }, { $set: { status: "expired", active: false } });
    return { released: true };
  }

  async sendConfirmation(booking) {
    if (booking.confirmationSentAt) return;
    const claimed = await ExpoBooking.findOneAndUpdate(
      { _id: booking._id, confirmationSentAt: null },
      { $set: { confirmationSentAt: new Date() } },
    );
    if (!claimed) return;
    this.sendTeamBookingEmail(booking);
    track({ path: booking.kind === "sponsor" ? "sponsor" : "exhibitor", step: "complete", utm: booking.tracking?.utm || {} });
    notifyExpoAdmins({
      kind: "expo_booking_paid",
      path: "/expo-bookings",
      refId: booking.reference,
      title: booking.kind === "sponsor" ? "Expo sponsorship secured" : "Expo booth secured",
      description: `${booking.company?.name} · ${booking.label} · ${money(booking.amount)} paid${booking.createdByAdmin ? " (marked paid by admin)" : " via Stripe"} · ${booking.reference}`,
    });
    smsCustomer({
      phone: booking.company?.phone,
      kind: "expo_booking_paid",
      refId: booking.reference,
      body: `BINS APP Expo 2027: Payment received, you're confirmed! ${booking.label}${booking.boothId && !String(booking.label).includes(booking.boothId) ? ` (location ${booking.boothId})` : ""} · ${money(booking.amount)} · Ref ${booking.reference}. Details are in your email.`,
    });
    const where = booking.boothId ? `<p><strong>Your location:</strong> ${booking.boothId}</p>` : "";
    const html = `
      <div style="font-family:Arial,sans-serif;max-width:560px">
        <h2 style="color:#0EBE3C">You're confirmed for the BINS APP Expo!</h2>
        <p>Hi ${escapeHtml(booking.company.contactName)},</p>
        <p>Thank you — your payment was received and your booking is <strong>secured</strong>.</p>
        <p><strong>Booking:</strong> ${escapeHtml(booking.label)}<br/>
        <strong>Reference:</strong> ${booking.reference}<br/>
        <strong>Amount paid:</strong> ${money(booking.amount)} (${booking.pricePhase === "standard" ? "standard" : "early-bird"} price)</p>
        ${where}
        <p><strong>Event:</strong> Saturday, March 6, 2027 · Orlando, FL · Venue to be announced</p>
        ${(booking.boothId || ["title", "platinum"].includes(booking.sponsorPackage)) && booking.showPublicly && booking.publicApproved !== false && booking.company?.logoUrl ? `<p>Your logo is now on your spot on the <a href="${escapeHtml(frontendBase())}/expo#floor-plan">expo floor plan</a>.</p>` : ""}
        <p>Our team will send exhibitor instructions (load-in times, display rules and badges) before the event.
        ${booking.createdByAdmin ? "" : "Your Stripe receipt is sent separately."}</p>
        <p>Questions? Reply to this email or call (407) 250-5860.</p>
        <p>— BINS APP Expo Team</p>
      </div>`;
    await sendAdminEmailToUser(booking.company.email, `Expo booking confirmed — ${booking.reference}`, true, html).catch((err) =>
      logger.warn("expo.confirmation_email_failed", { reference: booking.reference, err: err?.message }),
    );
  }

  /**
   * Email the expo team (client) every paid booking: company info, logo and
   * payment confirmation. Recipients: EXPO_TEAM_EMAIL (comma-separated),
   * default info@binsapp.ai. Never throws — a team email must not break a payment.
   */
  async sendTeamBookingEmail(booking, { needsReview = false } = {}) {
    try {
      if (!booking) return;
      const to = String(process.env.EXPO_TEAM_EMAIL || "info@binsapp.ai")
        .split(",")
        .map((e) => e.trim())
        .filter(Boolean);
      if (!to.length) return;
      const c = booking.company || {};
      const row = (k, v) =>
        v ? `<tr><td style="padding:6px 12px 6px 0;color:#64748b;white-space:nowrap;vertical-align:top">${k}</td><td style="padding:6px 0;color:#0f172a;font-weight:600">${v}</td></tr>` : "";
      const method = booking.createdByAdmin
        ? `Marked paid by admin${booking.invoiceNumber ? ` · invoice ${escapeHtml(booking.invoiceNumber)}` : ""}`
        : "Stripe Checkout";
      const pi = booking.stripePaymentIntentId
        ? `<a href="https://dashboard.stripe.com/payments/${escapeHtml(booking.stripePaymentIntentId)}">${escapeHtml(booking.stripePaymentIntentId)}</a>`
        : "";
      const paidAt = booking.paidAt ? new Date(booking.paidAt).toLocaleString("en-US", { timeZone: "America/New_York" }) + " ET" : "";
      const logo = c.logoUrl
        ? `<p style="margin:16px 0"><img src="${escapeHtml(c.logoUrl)}" alt="${escapeHtml(c.name)} logo" style="max-width:220px;max-height:120px;border:1px solid #e2e8f0;border-radius:8px;padding:8px;background:#fff"/><br/><a href="${escapeHtml(c.logoUrl)}" style="font-size:12px">Open logo file</a></p>`
        : `<p style="color:#b45309">No logo uploaded.</p>`;
      const where = booking.boothId ? ` · ${escapeHtml(booking.boothId)}` : "";
      const html = `
        <div style="font-family:Arial,sans-serif;max-width:600px">
          <h2 style="color:${needsReview ? "#b91c1c" : "#0EBE3C"};margin-bottom:4px">${needsReview ? "Paid — but the location was taken (needs review)" : "New Expo booking paid"}</h2>
          <p style="margin-top:0;color:#334155">${escapeHtml(booking.label)}${where} · <strong>${money(booking.amount)}</strong></p>
          ${logo}
          <h3 style="margin:18px 0 6px">Payment confirmation</h3>
          <table style="border-collapse:collapse;font-size:14px">
            ${row("Status", needsReview ? "Paid · needs review (refund or reassign)" : "Paid · secured")}
            ${row("Amount", `${money(booking.amount)} (${booking.pricePhase === "standard" ? "standard" : "early-bird"} price)`)}
            ${row("Method", method)}
            ${row("Paid at", paidAt)}
            ${row("Stripe payment", pi)}
            ${row("Reference", escapeHtml(booking.reference))}
          </table>
          <h3 style="margin:18px 0 6px">Exhibitor</h3>
          <table style="border-collapse:collapse;font-size:14px">
            ${row("Company", escapeHtml(c.name))}
            ${row("Contact", escapeHtml(c.contactName))}
            ${row("Email", c.email ? `<a href="mailto:${escapeHtml(c.email)}">${escapeHtml(c.email)}</a>` : "")}
            ${row("Phone", escapeHtml(c.phone))}
            ${row("Website", escapeHtml(c.website))}
            ${row("Industry", escapeHtml(c.industry))}
            ${row("Notes", escapeHtml(c.notes))}
            ${row("Logo on floor plan", booking.showPublicly ? (booking.publicApproved !== false ? "Yes — shown now" : "Hidden by admin") : "No (buyer opted out)")}
          </table>
          <p style="margin-top:20px"><a href="${escapeHtml(frontendBase())}/expo#floor-plan" style="background:#0EBE3C;color:#fff;padding:10px 16px;border-radius:6px;text-decoration:none;font-weight:bold">View floor plan</a></p>
          <p style="color:#64748b;font-size:12px">Manage it in Admin → Expo Bookings.</p>
        </div>`;
      const subject = `${needsReview ? "[Needs review] " : ""}Expo booking paid — ${c.name || "Exhibitor"} · ${booking.boothId || booking.label} · ${money(booking.amount)}`;
      await Promise.all(
        to.map((addr) =>
          sendAdminEmailToUser(addr, subject, true, html).catch((err) =>
            logger.warn("expo.team_email_failed", { reference: booking.reference, err: err?.message }),
          ),
        ),
      );
    } catch (err) {
      logger.warn("expo.team_email_failed", { reference: booking?.reference, err: err?.message });
    }
  }

  async sendCancellationNotice(booking, { paid = false } = {}) {
    const html = `
      <div style="font-family:Arial,sans-serif;max-width:560px">
        <h2 style="color:#b91c1c">Your BINS APP Expo booking was cancelled</h2>
        <p>Hi ${escapeHtml(booking.company.contactName)},</p>
        <p>Your Expo booking has been cancelled and the reserved location is no longer held.</p>
        <p><strong>Booking:</strong> ${escapeHtml(booking.label)}<br/>
        <strong>Reference:</strong> ${escapeHtml(booking.reference)}<br/>
        <strong>Company:</strong> ${escapeHtml(booking.company.name)}</p>
        ${paid ? `<p>Your payment of <strong>${money(booking.amount)}</strong> is not automatically refunded by cancelling this booking. Please contact our team about a refund.</p>` : ""}
        <p>If you believe this was a mistake or have questions, reply to this email or call (407) 250-5860.</p>
        <p>— BINS APP Expo Team</p>
      </div>`;
    await sendAdminEmailToUser(
      booking.company.email,
      `Expo booking cancelled — ${booking.reference}`,
      true,
      html,
      [],
      true,
    );
  }

  async sendBookingStatusNotice(booking, { subject, title, message }) {
    const html = `
      <div style="font-family:Arial,sans-serif;max-width:560px">
        <h2>${escapeHtml(title)}</h2>
        <p>Hi ${escapeHtml(booking.company.contactName)},</p>
        <p>${message}</p>
        <p><strong>Booking:</strong> ${escapeHtml(booking.label)}<br/>
        <strong>Reference:</strong> ${escapeHtml(booking.reference)}<br/>
        <strong>Amount:</strong> ${money(booking.amount)}</p>
        <p>If you have questions, reply to this email or call (407) 250-5860.</p>
        <p>— BINS APP Expo Team</p>
      </div>`;
    await sendAdminEmailToUser(booking.company.email, subject, true, html, [], true);
  }

  // ------------------------------------------------------------- admin
  async adminList({ status = "all", kind = "all", search = "", page = 1, limit = 25 } = {}) {
    await releaseExpiredHolds();
    const q = {};
    if (status !== "all") q.status = status;
    if (kind !== "all") q.kind = kind;
    const term = String(search || "").trim();
    if (term) {
      const rx = new RegExp(term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
      q.$or = [{ reference: rx }, { label: rx }, { boothId: rx }, { "company.name": rx }, { "company.email": rx }];
    }
    const p = Math.max(1, Number(page) || 1);
    const l = Math.min(100, Math.max(1, Number(limit) || 25));
    const [items, total, paidAgg, counts] = await Promise.all([
      ExpoBooking.find(q).sort({ createdAt: -1 }).skip((p - 1) * l).limit(l).lean(),
      ExpoBooking.countDocuments(q),
      ExpoBooking.aggregate([{ $match: { status: "paid" } }, { $group: { _id: null, sum: { $sum: "$amount" }, n: { $sum: 1 } } }]),
      ExpoBooking.aggregate([{ $group: { _id: "$status", n: { $sum: 1 } } }]),
    ]);
    const cfg = await getConfig();
    return {
      items,
      total,
      page: p,
      limit: l,
      revenue: paidAgg[0]?.sum || 0,
      paidCount: paidAgg[0]?.n || 0,
      counts: Object.fromEntries(counts.map((c) => [c._id, c.n])),
      config: {
        pricePhase: cfg.pricePhase,
        effectivePhase: effectivePhase(cfg),
        earlyBird: {
          enabled: cfg.earlyBird?.enabled !== false,
          endsAt: cfg.earlyBird?.endsAt || null,
          headline: cfg.earlyBird?.headline || "",
          subline: cfg.earlyBird?.subline || "",
        },
        prices: publicCatalog(effectivePhase(cfg), cfg),
        checkoutEnabled: cfg.checkoutEnabled,
        equipmentSalesEnabled: cfg.equipmentSalesEnabled === true,
        sanitationSalesEnabled: cfg.sanitationSalesEnabled === true,
        sponsorLimits: { gold: cfg.sponsorLimits?.gold ?? null, supporting: cfg.sponsorLimits?.supporting ?? null },
      },
    };
  }

  /**
   * Admin reservation for a negotiated deal / corporate invoice. Takes the
   * location (or sponsorship slot) off the market as "on hold" — it is NOT
   * secured until the admin marks it paid.
   */
  async adminCreateBooking(input) {
    const cfg = await getConfig();
    const phase = effectivePhase(cfg); // early-bird deadline is enforced here too
    let booth = null;
    let sponsorKey = null;
    let label;
    let listPrice;
    if (input.kind === "booth") {
      booth = parseBoothId(input.boothId);
      if (!booth) throw new BadRequestError("Unknown booth.");
      if (booth.category === "equipment" && cfg.equipmentSalesEnabled !== true) {
        throw new BadRequestError("Equipment showcase reservations are not open until venue placement and capacity are confirmed.");
      }
      assertSanitationOpen(booth, cfg);
      label = `${booth.label} ${booth.id}`;
      listPrice = priceFor(booth, phase);
    } else {
      sponsorKey = String(input.sponsorPackage || "");
      const pkg = SPONSOR_PACKAGES[sponsorKey];
      if (!pkg) throw new BadRequestError("Unknown sponsorship package.");
      label = pkg.label;
      listPrice = priceFor(pkg, phase);
      if (pkg.boothCategory || input.boothId) {
        booth = parseBoothId(input.boothId);
        if (!booth || (pkg.boothCategory && booth.category !== pkg.boothCategory)) {
          const c = BOOTH_CATEGORIES[pkg.boothCategory || "standard"];
          throw new BadRequestError(`Pick the included ${c.label} (${c.prefix}1–${c.prefix}${c.count}).`);
        }
        assertSanitationOpen(booth, cfg);
        label = `${pkg.label} + ${booth.label} ${booth.id}`;
      }
    }
    const amount = input.amount != null ? Number(input.amount) : listPrice;
    if (!(amount >= 0)) throw new BadRequestError("Enter the agreed amount.");

    await releaseExpiredHolds();
    const baseKeys = booth ? [`booth:${booth.id}`] : [];
    const slots = sponsorSlots(sponsorKey, cfg);
    if (!slots.length) throw new ConflictError(`${label} is sold out.`);
    for (const slot of slots) {
      try {
        const b = await ExpoBooking.create({
          reference: newReference(),
          kind: input.kind,
          sponsorPackage: sponsorKey,
          boothId: booth?.id || null,
          boothCategory: booth?.category || null,
          label,
          inventoryKeys: slot ? [...baseKeys, slot] : baseKeys,
          active: true,
          status: "invoiced",
          pricePhase: phase,
          amount,
          createdByAdmin: true,
          paymentMethodType: "offline",
          invoiceNumber: input.invoiceNumber || "",
          company: {
            name: input.companyName,
            contactName: input.contactName,
            email: input.email,
            phone: input.phone || "",
            website: input.website || "",
            industry: input.industry || "",
            notes: input.notes || "",
            logoUrl: input.logoUrl || "",
          },
          showPublicly: Boolean(input.showPublicly),
          publicApproved: true,
          adminNotes: input.adminNotes || "",
          tracking: { source: "admin" },
        });
        await this.sendBookingStatusNotice(b, {
          subject: `Expo booking reserved — payment pending — ${b.reference}`,
          title: "Your Expo booking is reserved, payment pending",
          message: `We’ve reserved this location while payment is arranged. It is not confirmed or secured until payment is received. Please follow the payment instructions from our team${b.invoiceNumber ? ` for invoice ${escapeHtml(b.invoiceNumber)}` : ""}.`,
        }).catch((err) =>
          logger.warn("expo.invoice_email_failed", { reference: b.reference, err: err?.message }),
        );
        return b.toObject();
      } catch (err) {
        if (err?.code !== DUPLICATE_KEY) throw err;
      }
    }
    throw new ConflictError(booth ? `${booth.id} is already held or secured.` : `${label} is no longer available.`);
  }

  async adminUpdate(id, { publicApproved, adminNotes, cancel, markPaid, invoiceNumber, logoUrl } = {}) {
    const booking = await ExpoBooking.findById(id);
    if (!booking) throw new NotFoundError("Booking not found.");
    if (typeof logoUrl === "string") booking.company.logoUrl = logoUrl;
    if (typeof publicApproved === "boolean") booking.publicApproved = publicApproved;
    if (typeof adminNotes === "string") booking.adminNotes = adminNotes;
    if (typeof invoiceNumber === "string") booking.invoiceNumber = invoiceNumber;
    if (markPaid) {
      // Offline payment verified by admin (invoice / bank transfer / check).
      if (booking.status !== "invoiced") throw new BadRequestError("Only admin reservations (invoiced) can be marked paid here.");
      booking.status = "paid";
      booking.paidAt = new Date();
      await booking.save();
      await this.sendConfirmation(booking);
      return (await ExpoBooking.findById(id).lean());
    }
    if (cancel) {
      const alreadyCancelled = booking.status === "cancelled";
      const wasPaid = booking.status === "paid" || booking.status === "needs_review";
      if (booking.status === "hold" && booking.stripeSessionId) {
        await stripe.checkout.sessions.expire(booking.stripeSessionId).catch(() => {});
      }
      // Paid bookings: refund in Stripe separately; this frees the location.
      booking.status = "cancelled";
      booking.active = false;
      await booking.save();
      if (!alreadyCancelled) {
        await this.sendCancellationNotice(booking, { paid: wasPaid }).catch((err) =>
          logger.warn("expo.cancellation_email_failed", { reference: booking.reference, err: err?.message }),
        );
      }
      return booking.toObject();
    }
    await booking.save();
    return booking.toObject();
  }

  async adminSetConfig({ pricePhase, checkoutEnabled, equipmentSalesEnabled, sanitationSalesEnabled, sponsorLimits, earlyBird } = {}) {
    const set = {};
    if (earlyBird) {
      if (typeof earlyBird.enabled === "boolean") {
        set["earlyBird.enabled"] = earlyBird.enabled;
        if (earlyBird.enabled) set.pricePhase = "early_bird"; // the toggle is now the only switch
      }
      if (earlyBird.endsAt !== undefined) set["earlyBird.endsAt"] = earlyBird.endsAt ? new Date(earlyBird.endsAt) : null;
      if (typeof earlyBird.headline === "string") set["earlyBird.headline"] = earlyBird.headline;
      if (typeof earlyBird.subline === "string") set["earlyBird.subline"] = earlyBird.subline;
    }
    if (pricePhase) set.pricePhase = pricePhase;
    if (typeof checkoutEnabled === "boolean") set.checkoutEnabled = checkoutEnabled;
    if (typeof equipmentSalesEnabled === "boolean") set.equipmentSalesEnabled = equipmentSalesEnabled;
    if (typeof sanitationSalesEnabled === "boolean") set.sanitationSalesEnabled = sanitationSalesEnabled;
    for (const k of ["gold", "supporting"]) {
      if (sponsorLimits && sponsorLimits[k] !== undefined) set[`sponsorLimits.${k}`] = sponsorLimits[k];
    }
    await ExpoConfig.updateOne({ key: "default" }, { $set: set }, { upsert: true });
    return getConfig();
  }
}

/**
 * Inventory slots for a sponsorship: "sponsor:gold#1".."#N" when it has a
 * limit (the unique index then stops overselling), [null] when unlimited,
 * [] when the limit is 0.
 */
function sponsorSlots(sponsorKey, cfg) {
  if (!sponsorKey) return [null];
  const limit = sponsorLimit(sponsorKey, cfg);
  if (limit == null) return [null];
  return Array.from({ length: limit }, (_, i) => `sponsor:${sponsorKey}#${i + 1}`);
}

function escapeHtml(v) {
  return String(v || "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
}

export { releaseExpiredHolds };
export default new ExpoService();
