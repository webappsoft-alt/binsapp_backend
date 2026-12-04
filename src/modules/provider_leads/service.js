import { normalizePhone, phoneLookupVariants } from "../../utils/phone.js";
import { sendAdminEmailToUser } from "../../utils/emailservice.js";
import mongoose from "mongoose";
import ProviderLead from "../../models/ProviderLead.js";
import Order from "../../models/Order.js";
import User from "../../models/User.js";
import Dustbin from "../../models/Dustbin.js";
import JunkRemoval from "../../models/JunkRemoval.js";
import { attachRepeats } from "../../utils/leadOrigin.js";
import TreeRemoval from "../../models/TreeRemoval.js";
import Notification from "../../models/Notification.js";
import OrderTimeline from "../../models/OrderTimeline.js";
import { sendNotification } from "../../utils/notifications.js";
import { io, connectedUsers } from "../../socket/socket.js";
import { NotFoundError, BadRequestError, ForbiddenError, ConflictError } from "../../utils/apiError.js";
import { stripeClient as stripe, captureHold, releaseHold } from "../../utils/paymentHold.js";
import { placeOverageHold, cancelPlacedHold, quoteHold } from "../../utils/overageHold.js";
import {
  assertLeadAccess,
  findLeadForAccess,
  ensureLeadAccessToken,
} from "./access.js";

// A customer has this long to finish paying before another accept can start.
const ACCEPT_LOCK_MS = 2 * 60 * 1000;
const LEAD_POPULATE = [
  ["provider", "name comp_name profilePicture rating total_reviews phone email address city"],
  ["customer", "name email phone profilePicture"],
  ["order", "orderNumber status total_price start_date end_date to_id source user"],
];
const estimateCents = (lead) => Math.round(Number(lead?.estimate?.estimatedPrice || 0) * 100);

/** A sent estimate past its "valid until" date can't be paid or accepted. */
export function isEstimateExpired(lead, now = new Date()) {
  const until = lead?.estimate?.validUntil;
  return lead?.status === "estimate_sent" && Boolean(until) && new Date(until) < now;
}

const expiredMessage = (lead) =>
  `This estimate expired on ${new Date(lead.estimate.validUntil).toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
  })}. Ask the owner to send a new price.`;

/** Add `estimateExpired` to leads returned to the apps. */
function withExpiry(list) {
  const now = new Date();
  return (list || []).map((l) => {
    const obj = l?.toObject ? l.toObject() : l;
    return { ...obj, estimateExpired: isEstimateExpired(obj, now) };
  });
}
import logger from "../../config/logger.js";
import { sendSMS } from "../../utils/sendSMS.js";
import config from "../../config/env.js";
import { generateOTP } from "../../utils/Generator.js";
import { getOperatorJunkEligibility } from "../../utils/junkEligibility.js";

class ProviderLeadsService {
  /**
   * Create a new direct lead requested from a specific provider's profile
   */
  async createDirectLead({
    providerId,
    customerInfo,
    serviceType = "Dumbster",
    dumpsterSize = "20",
    dumpsterId = null,
    projectType = "General Cleanout",
    startDate = null,
    numDays = 3,
    placementNotes = "",
    drivewayProtection = true,
    customerId = null,
  }) {
    if (!providerId) {
      throw new BadRequestError("Provider ID is required to create a direct lead.");
    }

    if (!customerInfo?.name || !customerInfo?.email) {
      throw new BadRequestError("Customer name and email are required.");
    }

    // Verify provider exists
    const provider = await User.findById(providerId);
    if (!provider) {
      throw new NotFoundError("Selected bin provider does not exist.");
    }

    // Verify provider service qualification (active inventory, insurance COI, license)
    if (serviceType === "Dumbster") {
      const dumpsterBins = await Dustbin.find({
        user: provider._id,
        dumbster: { $ne: null },
        status: "active",
        verify: true,
      })
        .populate("dumbster")
        .lean();
      if (dumpsterBins.length === 0) {
        throw new BadRequestError("This provider currently has no active dumpster fleet listed.");
      }
      if (dumpsterBins.length > 0 && dumpsterSize) {
        const availableSizes = dumpsterBins
          .map((b) => String(b.dumbster?.size || "").trim().toLowerCase())
          .filter(Boolean);
        const reqSize = String(dumpsterSize).trim().toLowerCase();
        if (
          availableSizes.length > 0 &&
          !availableSizes.some((s) => s === reqSize || s.includes(reqSize) || reqSize.includes(s))
        ) {
          throw new BadRequestError(`This provider does not offer a ${dumpsterSize} yard dumpster.`);
        }
      }
    } else if (serviceType === "Junk Removal") {
      const junkEligibility = await getOperatorJunkEligibility(provider);
      if (!junkEligibility.eligible) {
        throw new BadRequestError(
          "This provider requires active verified bins and an uploaded insurance file (or an approved Junk Removal application) for Junk Removal."
        );
      }
    } else if (serviceType === "Tree Removal") {
      const treeProfile = await TreeRemoval.findOne({ userId: provider._id }).lean();
      const hasTreeLicense = Boolean(
        treeProfile?.Tree_removal_license ||
        treeProfile?.isTreeRemovalLicenseApproved ||
        (Array.isArray(treeProfile?.drivers_license) && treeProfile.drivers_license.length > 0)
      );
      const hasTreeInsurance = Boolean(
        treeProfile?.COI || treeProfile?.isCOIApproved || provider.isInsured
      );
      const hasTreeRemoval = Boolean(
        (treeProfile && treeProfile.status !== "rejected" && (hasTreeLicense || hasTreeInsurance)) ||
        provider.treeRemoval ||
        provider.access_types === "treeRemoval"
      );
      if (!hasTreeRemoval) {
        throw new BadRequestError("This provider is not currently licensed or certified for Tree Services.");
      }
    } else if (serviceType === "Porta Potty") {
      const portaBins = await Dustbin.find({
        user: provider._id,
        portaPotty: { $ne: null },
        status: "active",
        verify: true,
      }).lean();
      if (portaBins.length === 0) {
        throw new BadRequestError("This provider does not currently offer active Porta Potty sanitation services.");
      }
    }

    // Attempt to link customer if customerId provided, or check if email matches a user
    let linkedCustomerId = customerId;
    if (!linkedCustomerId && customerInfo?.email) {
      const existingUser = await User.findOne({
        email: customerInfo.email.trim().toLowerCase(),
      });
      if (existingUser) {
        linkedCustomerId = existingUser._id;
      }
    }

    const lead = new ProviderLead({
      provider: provider._id,
      customer: linkedCustomerId || null,
      customerInfo: {
        name: customerInfo.name.trim(),
        email: customerInfo.email.trim().toLowerCase(),
        phone: customerInfo.phone ? customerInfo.phone.trim() : "",
        address: customerInfo.address ? customerInfo.address.trim() : "",
        city: customerInfo.city ? customerInfo.city.trim() : "",
        state: customerInfo.state ? customerInfo.state.trim() : "",
        zip: customerInfo.zip ? customerInfo.zip.trim() : "",
        coordinates: customerInfo.coordinates || undefined,
      },
      serviceType,
      dumpsterSize: String(dumpsterSize),
      dumpster: dumpsterId || null,
      projectType,
      startDate: startDate ? new Date(startDate) : null,
      numDays: Number(numDays) > 0 ? Number(numDays) : 3,
      placementNotes,
      drivewayProtection: drivewayProtection !== false,
      status: "pending",
      source: "provider_profile",
      createdBy: "customer",
    });

    await lead.save();

    // 1. In-app Notification + FCM Push for provider
    try {
      const leadTitle = `New Direct Lead: ${lead.leadNumber}`;
      const leadBody = `${lead.customerInfo.name} requested a direct quote for a ${lead.dumpsterSize} Yard ${lead.serviceType || 'dumpster'} in ${lead.customerInfo.city || 'your service area'}. Tap to generate an estimate.`;

      await sendNotification({
        user: linkedCustomerId || provider._id,
        to_id: provider._id,
        type: "provider_lead",
        title: leadTitle,
        description: leadBody,
        fcmtoken: provider.fcmtoken || "",
        email: provider.email || "",
        isImportant: true,
        metadata: {
          kind: "provider_lead",
          leadId: lead._id.toString(),
          leadNumber: lead.leadNumber,
          customerName: lead.customerInfo.name,
          serviceType: lead.serviceType || "Dumbster",
          dumpsterSize: String(lead.dumpsterSize || ""),
        },
      });
    } catch (notifErr) {
      logger.warn("Failed to create provider lead notification:", notifErr);
    }

    // 2. Real-time socket notification to provider
    try {
      if (io) {
        const payload = {
          leadId: lead._id,
          leadNumber: lead.leadNumber,
          customerName: lead.customerInfo.name,
          dumpsterSize: lead.dumpsterSize,
          serviceType: lead.serviceType,
          city: lead.customerInfo.city,
          createdAt: lead.createdAt,
        };

        const providerSocketId = connectedUsers?.get(provider._id.toString());
        const providerTarget = providerSocketId || `user_${provider._id.toString()}`;

        io.to(providerTarget).emit("new_provider_lead", payload);
        io.to(providerTarget).emit("leads:count_update", { type: "increment" });


      }
    } catch (sockErr) {
      logger.warn("Failed to emit socket for provider lead:", sockErr);
    }

    // 3. Direct SMS notifications for new lead (to Provider and Customer confirmation)
    try {
      const rawFrontendBase =
        config.get("redirectFrontendUrl") ||
        config.get("redirectUrl") ||
        "https://binsapp.ai";
      const frontendBase =
        rawFrontendBase.includes("localhost") || rawFrontendBase.includes("127.0.0.1")
          ? "https://binsapp.ai"
          : rawFrontendBase;

      // (A) SMS to Provider
      if (provider.phone) {
        const provMsg = `BINS APP: New direct quote lead #${lead.leadNumber} received from ${lead.customerInfo.name} for a ${lead.dumpsterSize} Yard ${lead.serviceType || 'dumpster'} in ${lead.customerInfo.city || 'your service area'}. Submit estimate: ${frontendBase}/renter/leads`;
        await sendSMS({
          to: provider.phone,
          body: provMsg,
          type: "lead_alert",
          metadata: { leadId: lead._id.toString(), leadNumber: lead.leadNumber, role: "provider" },
        }).catch((err) => logger.warn("Failed to send lead SMS to provider:", err));
      }

      // (B) SMS Confirmation to Customer
      const customerPhone =
        lead.customerInfo?.phone ||
        (linkedCustomerId ? (await User.findById(linkedCustomerId))?.phone : null);
      if (customerPhone) {
        const provName =
          provider.comp_name?.trim() || provider.name?.trim() || "the verified provider";
        const custMsg = `BINS APP: Hi ${lead.customerInfo.name}, your quote request #${lead.leadNumber} has been received by ${provName}. You will receive an estimate shortly!`;
        await sendSMS({
          to: customerPhone,
          body: custMsg,
          type: "lead_alert",
          metadata: { leadId: lead._id.toString(), leadNumber: lead.leadNumber, role: "customer" },
        }).catch((err) => logger.warn("Failed to send lead confirmation SMS to customer:", err));
      }
    } catch (smsErr) {
      logger.warn("Direct lead SMS dispatch error:", smsErr);
    }

    return lead;
  }

  /**
   * Fetch leads for a specific provider
   */
  async getProviderLeads(providerId, { status = "all", page = 1, limit = 20, search = "" } = {}) {
    const query = { provider: providerId };
    if (status && status !== "all") {
      query.status = status;
    }
    // Server-side search over lead #, customer and service fields (counts stay unfiltered).
    const term = String(search || "").trim().slice(0, 80);
    if (term) {
      const rx = new RegExp(term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
      query.$or = [
        { leadNumber: rx },
        { "customerInfo.name": rx },
        { "customerInfo.email": rx },
        { "customerInfo.phone": rx },
        { "customerInfo.city": rx },
        { "customerInfo.address": rx },
        { serviceType: rx },
        { dumpsterSize: rx },
      ];
    }
    limit = Math.min(200, Math.max(1, Number(limit) || 20));

    const skip = (Number(page) - 1) * Number(limit);
    const [leads, total, counts] = await Promise.all([
      ProviderLead.find(query)
        .populate("customer", "name email phone profilePicture")
        .populate("order", "status total_price start_date end_date to_id")
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(Number(limit)),
      ProviderLead.countDocuments(query),
      ProviderLead.aggregate([
        { $match: { provider: new mongoose.Types.ObjectId(providerId) } },
        { $group: { _id: "$status", count: { $sum: 1 } } },
      ]),
    ]);

    const statusCounts = {
      all: 0,
      pending: 0,
      estimate_sent: 0,
      converted: 0,
      declined: 0,
    };

    counts.forEach((c) => {
      statusCounts[c._id] = c.count;
      statusCounts.all += c.count;
    });

    return {
      leads: withExpiry(await attachRepeats(leads)),
      pagination: {
        total,
        page: Number(page),
        limit: Number(limit),
        totalPages: Math.ceil(total / Number(limit)) || 1,
      },
      counts: statusCounts,
    };
  }

  /**
   * Fetch leads created by a customer
   */
  async getCustomerLeads({ customerId = null, email = null } = {}) {
    const orQuery = [];
    if (customerId) {
      orQuery.push({ customer: customerId });
    }
    if (email) {
      orQuery.push({ "customerInfo.email": email.trim().toLowerCase() });
    }

    if (orQuery.length === 0) {
      return [];
    }

    const leads = await ProviderLead.find({ $or: orQuery })
      .populate("provider", "name comp_name profilePicture rating total_reviews phone address city")
      .populate("order", "status total_price start_date end_date")
      .sort({ createdAt: -1 });

    return withExpiry(leads);
  }

  /**
   * Paginated + filtered customer leads (commercial portal quotes table).
   * Counts are computed over the customer's full lead set so filter tabs stay accurate.
   */
  async getCustomerLeadsPaged({ customerId = null, email = null, page = 1, limit = 10, status = "all", search = "", hasEstimate = false } = {}) {
    const orQuery = [];
    if (customerId) orQuery.push({ customer: customerId });
    if (email) orQuery.push({ "customerInfo.email": String(email).trim().toLowerCase() });
    const pageNum = Math.max(1, Number(page) || 1);
    const limitNum = Math.min(100, Math.max(1, Number(limit) || 10));
    if (orQuery.length === 0) {
      return { leads: [], total: 0, page: pageNum, limit: limitNum, totalPages: 1, counts: { all: 0 } };
    }

    const baseScope = { $or: orQuery };
    // Estimates view: only requests the provider has priced.
    const scope = hasEstimate ? { $and: [baseScope, { "estimate.estimatedPrice": { $gt: 0 } }] } : baseScope;
    const query = { $and: [scope] };
    const STATUS_GROUPS = {
      pending: ["pending"],
      estimate_sent: ["estimate_sent"],
      converted: ["converted", "estimate_accepted"],
      declined: ["declined", "cancelled"],
    };
    if (status && status !== "all" && STATUS_GROUPS[status]) {
      query.$and.push({ status: { $in: STATUS_GROUPS[status] } });
    }
    const q = String(search || "").trim().slice(0, 80);
    if (q) {
      const rx = new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
      const providers = await User.find({ $or: [{ name: rx }, { comp_name: rx }] }).select("_id").limit(50).lean();
      query.$and.push({
        $or: [
          { leadNumber: rx },
          { serviceType: rx },
          { dumpsterSize: rx },
          { projectType: rx },
          { "customerInfo.address": rx },
          { "customerInfo.city": rx },
          ...(providers.length ? [{ provider: { $in: providers.map((p) => p._id) } }] : []),
        ],
      });
    }

    const [leads, total, grouped] = await Promise.all([
      ProviderLead.find(query)
        .populate("provider", "name comp_name profilePicture rating total_reviews phone address city")
        .populate("order", "status total_price start_date end_date")
        .sort({ createdAt: -1 })
        .skip((pageNum - 1) * limitNum)
        .limit(limitNum),
      ProviderLead.countDocuments(query),
      ProviderLead.aggregate([{ $match: scope }, { $group: { _id: "$status", n: { $sum: 1 } } }]),
    ]);

    const by = grouped.reduce((acc, r) => ({ ...acc, [r._id]: r.n }), {});
    const counts = {
      all: Object.values(by).reduce((a, b) => a + b, 0),
      pending: by.pending || 0,
      estimate_sent: by.estimate_sent || 0,
      estimatesReady: by.estimate_sent || 0,
      converted: (by.converted || 0) + (by.estimate_accepted || 0),
      declined: (by.declined || 0) + (by.cancelled || 0),
    };
    return { leads: withExpiry(await attachRepeats(leads)), total, page: pageNum, limit: limitNum, totalPages: Math.ceil(total / limitNum) || 1, counts };
  }

  /**
   * Fetch single lead details
   */
  async getLeadById(leadId, ctx = {}) {
    const lead = await findLeadForAccess(leadId, LEAD_POPULATE);
    // Only the customer, the owner, an admin or someone with the private
    // SMS link may see a lead (it holds the customer's contact details).
    assertLeadAccess(lead, ctx);

    const leadObj = lead.toObject ? lead.toObject() : lead;
    delete leadObj.accessToken;
    leadObj.estimateExpired = isEstimateExpired(leadObj);
    if (leadObj.provider) {
      leadObj.provider.displayName =
        leadObj.provider.comp_name?.trim() ||
        leadObj.provider.name?.trim() ||
        "Verified Operator";
    }

    return leadObj;
  }

  /**
   * Provider sends or updates an estimate for a direct lead
   */
  async createOrUpdateEstimate(
    leadId,
    providerId,
    {
      estimatedPrice,
      includedTons = 2,
      rentalDays = 3,
      extraDayPrice = 20,
      overagePerTon = 75,
      deliveryFee = 0,
      validDays = 7,
      providerNotes = "",
    }
  ) {
    const lead = await ProviderLead.findById(leadId);
    if (!lead) {
      throw new NotFoundError("Lead record not found.");
    }

    if (lead.provider.toString() !== providerId.toString()) {
      throw new ForbiddenError("You are not authorized to quote this lead.");
    }

    // Re-sending is how an owner renews an expired price, but a booked or
    // cancelled lead can't be quoted again (that could create a second order).
    if (["converted", "cancelled"].includes(lead.status) || lead.acceptLockAt) {
      throw new BadRequestError(`This lead is already ${lead.status} and can't get a new estimate.`);
    }

    if (!estimatedPrice || Number(estimatedPrice) <= 0) {
      throw new BadRequestError("Valid estimated price is required.");
    }

    // Release any card authorization the customer made for the old price.
    const oldPaymentId = lead.estimate?.paymentIntentId;
    if (oldPaymentId) {
      await releaseHold(oldPaymentId).catch(() => {});
    }

    const validUntilDate = new Date();
    validUntilDate.setDate(validUntilDate.getDate() + (Number(validDays) || 7));

    lead.estimate = {
      estimatedPrice: Math.round(Number(estimatedPrice)),
      includedTons: Number(includedTons) || 2,
      rentalDays: Number(rentalDays) || lead.numDays || 3,
      extraDayPrice: Number(extraDayPrice) || 20,
      overagePerTon: Number(overagePerTon) || 75,
      deliveryFee: Number(deliveryFee) || 0,
      validUntil: validUntilDate,
      providerNotes: providerNotes?.trim() || "",
      sentAt: new Date(),
      respondedAt: null,
    };

    lead.status = "estimate_sent";
    await lead.save();

    // Notify customer
    try {
      const provider = await User.findById(providerId);
      const providerName = provider?.comp_name || provider?.name || "The Hauler";

      let customerUser = null;
      if (lead.customer) {
        customerUser = await User.findById(lead.customer);
      } else if (lead.customerInfo?.email) {
        customerUser = await User.findOne({
          email: lead.customerInfo.email.trim().toLowerCase(),
        });
      }

      const estimateTitle = `Direct Estimate Received: ${lead.leadNumber}`;
      const estimateBody = `${providerName} sent you an estimate of $${lead.estimate.estimatedPrice} for your ${lead.dumpsterSize} Yard ${lead.serviceType || 'dumpster'} request. Tap to view and accept.`;

      if (customerUser) {
        if (!lead.customer) {
          lead.customer = customerUser._id;
          await lead.save();
        }

        await sendNotification({
          user: providerId,
          to_id: customerUser._id,
          type: "provider_estimate",
          title: estimateTitle,
          description: estimateBody,
          fcmtoken: customerUser.fcmtoken || "",
          email: customerUser.email || lead.customerInfo.email || "",
          isImportant: true,
          metadata: {
            kind: "provider_estimate",
            leadId: lead._id.toString(),
            leadNumber: lead.leadNumber,
            providerName,
            estimatedPrice: String(lead.estimate.estimatedPrice),
          },
        });

        if (io) {
          const payload = {
            leadId: lead._id,
            leadNumber: lead.leadNumber,
            providerName,
            estimatedPrice: lead.estimate.estimatedPrice,
          };

          const customerSocketId = connectedUsers?.get(customerUser._id.toString());
          const customerTarget = customerSocketId || `user_${customerUser._id.toString()}`;

          io.to(customerTarget).emit("new_provider_estimate", payload);
          io.to(customerTarget).emit("quotes:count_update", { type: "new_estimate" });


        }
      } else if (lead.customerInfo?.email) {
        // Guest customer: send notification email
        await sendNotification({
          user: providerId,
          to_id: providerId,
          type: "provider_estimate",
          title: estimateTitle,
          description: estimateBody,
          noti: false,
          email: lead.customerInfo.email,
          isImportant: true,
        }).catch((err) => logger.warn("Guest estimate email failed:", err));
      }

      // Direct SMS Notification to Customer with Estimate details and link to view/accept
      try {
        const rawFrontendBase =
          config.get("redirectFrontendUrl") ||
          config.get("redirectUrl") ||
          "https://binsapp.ai";
        const frontendBase =
          rawFrontendBase.includes("localhost") || rawFrontendBase.includes("127.0.0.1")
            ? "https://binsapp.ai"
            : rawFrontendBase;

        const customerPhone =
          lead.customerInfo?.phone || customerUser?.phone || "";

        if (customerPhone) {
          const linkToken = await ensureLeadAccessToken(lead._id);
          const estimateLink = `${frontendBase}/bins-providers/estimate/${lead._id}${
            linkToken ? `?t=${encodeURIComponent(linkToken)}` : ""
          }`;
          const estimateSmsBody = `BINS APP: ${providerName} sent you an estimate of $${lead.estimate.estimatedPrice} for your ${lead.dumpsterSize} Yard ${lead.serviceType || 'dumpster'} request (${lead.estimate.rentalDays} days rental). Review & accept your quote here: ${estimateLink}`;

          await sendSMS({
            to: customerPhone,
            body: estimateSmsBody,
            type: "estimate_sent",
            metadata: { leadId: lead._id.toString(), leadNumber: lead.leadNumber, estimatedPrice: lead.estimate.estimatedPrice },
          }).catch((err) =>
            logger.warn("Failed to send estimate SMS to customer:", err)
          );
        }
      } catch (smsErr) {
        logger.warn("Estimate SMS dispatch error:", smsErr);
      }
    } catch (notifErr) {
      logger.warn("Failed to notify customer of estimate:", notifErr);
    }

    return lead;
  }

  /** The customer account an estimate is billed to (created if needed). */
  async resolveEstimateCustomer(lead, user) {
    if (user?._id && !["admin", "superadmin"].includes(user.role)) {
      const leadEmail = String(lead.customerInfo?.email || "").trim().toLowerCase();
      const isLeadCustomer =
        (lead.customer && String(lead.customer._id || lead.customer) === String(user._id)) ||
        (leadEmail && String(user.email || "").trim().toLowerCase() === leadEmail);
      if (isLeadCustomer) return User.findById(user._id);
    }
    if (lead.customer) {
      const existing = await User.findById(lead.customer._id || lead.customer);
      if (existing) return existing;
    }
    const email = String(lead.customerInfo?.email || "").trim().toLowerCase();
    if (!email) throw new BadRequestError("Customer account is required to pay for this estimate.");
    let found = await User.findOne({ email });
    if (!found) {
      found = await User.create({
        name: lead.customerInfo.name,
        email,
        phone: lead.customerInfo.phone || "",
        address: lead.customerInfo.address || lead.customerInfo.city || "",
        role: "rentee",
        type: "rentee",
        status: "online",
      });
    }
    return found;
  }

  /**
   * Step 1 of accepting: create (or reuse) the card payment for the estimate.
   * The amount always comes from the saved estimate, never from the browser.
   * It is an authorization only — captured in acceptEstimate once the
   * overage hold is in place.
   */
  async createEstimatePayment(leadId, ctx = {}) {
    const lead = await findLeadForAccess(leadId);
    assertLeadAccess(lead, ctx, ["customer", "link"]);

    if (lead.status !== "estimate_sent") {
      throw new BadRequestError("This estimate can no longer be accepted.");
    }
    if (isEstimateExpired(lead)) {
      throw new BadRequestError(expiredMessage(lead));
    }
    const amount = estimateCents(lead);
    if (!(amount > 0)) {
      throw new BadRequestError("This lead does not have a valid estimate to accept.");
    }

    // Reuse an unfinished payment for this estimate instead of making a new one.
    const prevId = lead.estimate?.paymentIntentId;
    if (prevId) {
      try {
        const prev = await stripe.paymentIntents.retrieve(prevId);
        if (prev.amount === amount && prev.metadata?.leadId === String(lead._id)) {
          if (prev.status === "requires_capture") {
            return { alreadyAuthorized: true, paymentIntentId: prev.id, amount: amount / 100 };
          }
          if (["requires_payment_method", "requires_confirmation", "requires_action"].includes(prev.status)) {
            return { clientSecret: prev.client_secret, paymentIntentId: prev.id, amount: amount / 100 };
          }
        } else if (prev.status !== "canceled" && prev.status !== "succeeded") {
          // Estimate changed since — drop the stale payment.
          await stripe.paymentIntents.cancel(prev.id).catch(() => {});
        }
      } catch (err) {
        logger.warn("Could not reuse estimate payment", { leadId: String(lead._id), err: err.message });
      }
    }

    const customer = await this.resolveEstimateCustomer(lead, ctx.user);
    if (!customer.cus_id) {
      const stripeCustomer = await stripe.customers.create({
        email: customer.email || undefined,
        name: customer.name || undefined,
        metadata: { userId: String(customer._id) },
      });
      customer.cus_id = stripeCustomer.id;
      await customer.save();
    }

    const pi = await stripe.paymentIntents.create({
      amount,
      currency: "usd",
      customer: customer.cus_id,
      // Saved for the overage hold / any overage charge after the job.
      setup_future_usage: "off_session",
      // Card only: the overage hold placed at accept is a card authorization.
      payment_method_types: ["card"],
      capture_method: "manual",
      description: `Estimate ${lead.leadNumber}`,
      metadata: {
        flow: "estimate_accept",
        leadId: String(lead._id),
        leadNumber: lead.leadNumber || "",
        userId: String(customer._id),
        base_price: (amount / 100).toFixed(2),
      },
    });

    await ProviderLead.updateOne(
      { _id: lead._id },
      { $set: { "estimate.paymentIntentId": pi.id, ...(lead.customer ? {} : { customer: customer._id }) } },
    );

    return { clientSecret: pi.client_secret, paymentIntentId: pi.id, amount: amount / 100 };
  }

  /**
   * Step 2: customer accepts a PAID estimate -> order assigned to this owner.
   * Same money flow as a normal card order at owner accept: overage hold
   * first, then the rental is captured; the owner is paid at completion.
   */
  async acceptEstimate(leadId, { user = null, token = null, paymentIntentId = null } = {}) {
    const lead = await findLeadForAccess(leadId, [["provider"]]);
    assertLeadAccess(lead, { user, token }, ["customer", "link"]);

    if (lead.status !== "estimate_sent") {
      throw new BadRequestError(`Cannot accept estimate in status '${lead.status}'. Estimate must be in 'estimate_sent'.`);
    }
    if (!lead.estimate?.estimatedPrice) {
      throw new BadRequestError("This lead does not have a valid estimate to accept.");
    }
    if (isEstimateExpired(lead)) {
      if (paymentIntentId) await releaseHold(paymentIntentId).catch(() => {});
      throw new BadRequestError(expiredMessage(lead));
    }
    if (!paymentIntentId) {
      throw new BadRequestError("Please pay for the estimate to accept it.");
    }

    // One accept at a time per lead.
    const locked = await ProviderLead.findOneAndUpdate(
      {
        _id: lead._id,
        status: "estimate_sent",
        $or: [{ acceptLockAt: null }, { acceptLockAt: { $lt: new Date(Date.now() - ACCEPT_LOCK_MS) } }],
      },
      { $set: { acceptLockAt: new Date() } },
    );
    if (!locked) {
      throw new ConflictError("This estimate is already being accepted. Please wait a moment.");
    }

    const providerId = lead.provider._id || lead.provider;
    const startDate = lead.startDate || new Date();
    const rentalDays = lead.estimate.rentalDays || lead.numDays || 3;
    const endDate = new Date(startDate.getTime() + rentalDays * 86400000);
    const orderTotal = lead.estimate.estimatedPrice;
    const orderNumber = generateOTP(5, { alphabet: true, numeric: true });
    let newOrder;

    try {
      // The payment must be the one made for THIS estimate, for the full amount.
      let pi;
      try {
        pi = await stripe.paymentIntents.retrieve(paymentIntentId);
      } catch {
        throw new BadRequestError("Payment not found. Please pay again.");
      }
      if (
        pi.metadata?.flow !== "estimate_accept" ||
        pi.metadata?.leadId !== String(lead._id) ||
        pi.amount !== estimateCents(lead)
      ) {
        throw new BadRequestError("This payment does not match the estimate. Please pay again.");
      }
      if (pi.status === "succeeded") {
        if (await Order.exists({ paymentId: pi.id })) {
          throw new ConflictError("This payment was already used for an order.");
        }
      } else if (pi.status !== "requires_capture") {
        throw new BadRequestError("Your card payment is not complete yet. Please pay again.");
      }
      const orderUserId = pi.metadata.userId;
      if (!orderUserId) throw new BadRequestError("Payment is missing the customer. Please pay again.");

      let holdQuote = null;
      if ((lead.serviceType || "Dumbster") === "Dumbster") {
        try {
          holdQuote = await quoteHold({ size: lead.dumpsterSize, category: lead.projectType });
        } catch (quoteErr) {
          logger.warn("Estimate overage hold quote failed", quoteErr);
        }
      }

      // Create the Order EXCLUSIVELY assigned to this provider with accepted status!
      newOrder = new Order({
        user: orderUserId,
        to_id: providerId, // Directly assigned to this provider!
        userIds: [providerId], // ONLY this provider receives it!
        accepted_by: [providerId], // Marked as accepted by this provider
        orderNumber,
        source: "direct_lead", // Marks that this order originated from direct profile lead!
        leadId: lead._id,
        leadNumber: lead.leadNumber,
        service_type: lead.serviceType || "Dumbster",
        dumbster: lead.dumpster || undefined,
        start_date: startDate,
        end_date: endDate,
        num_days: rentalDays,
        price: orderTotal,
        amount: orderTotal,
        total_price: orderTotal,
        address: lead.customerInfo.address || `${lead.customerInfo.city}, ${lead.customerInfo.state}` || "Service Territory",
        location: lead.customerInfo.coordinates && lead.customerInfo.coordinates.length >= 2
          ? { type: "Point", coordinates: lead.customerInfo.coordinates }
          : undefined,
        placementNote: lead.placementNotes || "",
        driveaway: lead.drivewayProtection !== false,
        status: "accepted", // Immediately active for provider and customer!
        payment_type: "stripe",
        paymentId: pi.id,
        // What the customer agreed to in the estimate (used when the job is
        // weighed and completed).
        includedTons: Number(lead.estimate.includedTons) || 0,
        overagePerTon: Number(lead.estimate.overagePerTon) || 0,
        overageEnforced: Number(lead.estimate.overagePerTon) > 0,
        metadata: {
          ...(holdQuote ? { overageHoldQuote: holdQuote } : {}),
          estimateTerms: {
            leadNumber: lead.leadNumber,
            estimatedPrice: Number(lead.estimate.estimatedPrice) || 0,
            includedTons: Number(lead.estimate.includedTons) || 0,
            overagePerTon: Number(lead.estimate.overagePerTon) || 0,
            extraDayPrice: Number(lead.estimate.extraDayPrice) || 0,
            deliveryFee: Number(lead.estimate.deliveryFee) || 0,
            rentalDays,
            validUntil: lead.estimate.validUntil || null,
          },
        },
      });

      // Mandatory overage hold first; if it fails, nothing is charged.
      const holdResult = await placeOverageHold(newOrder);
      if (!holdResult.success) {
        await releaseHold(pi.id);
        await ProviderLead.updateOne({ _id: lead._id }, { $set: { "estimate.paymentIntentId": null } });
        throw new BadRequestError(
          "Your card could not be authorized for the temporary overage hold, so nothing was charged. Please try another card.",
        );
      }
      const captureResult = await captureHold(pi.id);
      if (!captureResult.success && !captureResult.alreadyCaptured) {
        if (holdResult.hold) await cancelPlacedHold(holdResult.hold);
        await releaseHold(pi.id);
        await ProviderLead.updateOne({ _id: lead._id }, { $set: { "estimate.paymentIntentId": null } });
        throw new BadRequestError("Your card could not be charged. Please try another card.");
      }

      newOrder.metadata = {
        ...(newOrder.metadata || {}),
        paymentHoldStatus: "captured",
        capturedAt: new Date(),
      };
      if (holdResult.hold) newOrder.overageHold = holdResult.hold;
      await newOrder.save();
    } finally {
      await ProviderLead.updateOne({ _id: lead._id }, { $set: { acceptLockAt: null } });
    }
    const orderUserId = newOrder.user;
    if (!lead.customer) lead.customer = orderUserId;

    // Increment provider order statistics
    try {
      await User.findByIdAndUpdate(providerId, {
        $inc: {
          "ordersDetails.total": 1,
          "ordersDetails.accepted": 1,
        },
      });
    } catch (userStatErr) {
      logger.warn("Failed to increment provider ordersDetails:", userStatErr);
    }

    // Record order timeline entry
    try {
      await OrderTimeline.create({
        order: newOrder._id,
        orderDeatil: newOrder,
        title: "Order Accepted via Direct Quote",
        description: `Direct estimate #${lead.leadNumber} ($${orderTotal}) was accepted. Order is confirmed.`,
        date: new Date(),
      });
    } catch (tlErr) {
      logger.warn("Failed to create OrderTimeline for direct lead:", tlErr);
    }

    // Update lead status
    lead.status = "converted";
    lead.order = newOrder._id;
    lead.estimate.respondedAt = new Date();
    await lead.save();

    // Notify provider that direct lead converted into an order!
    try {
      const providerUser = await User.findById(providerId);
      const notifTitle = `Direct Lead Converted! Order Created (${lead.leadNumber})`;
      const notifBody = `${lead.customerInfo.name} accepted your $${orderTotal} estimate. Order #${orderNumber} has been created and assigned directly to you.`;

      await sendNotification({
        user: orderUserId,
        to_id: providerId,
        type: "order",
        order: newOrder._id,
        title: notifTitle,
        description: notifBody,
        fcmtoken: providerUser?.fcmtoken || "",
        email: providerUser?.email || "",
        isImportant: true,
        metadata: {
          kind: "order_created",
          orderId: newOrder._id.toString(),
          orderNumber,
          leadId: lead._id.toString(),
          leadNumber: lead.leadNumber,
        },
      });

      // Also notify customer with push notification and in-app confirmation
      try {
        const customerUser = await User.findById(orderUserId);
        const custTitle = `Order Confirmed! (#${orderNumber})`;
        const custBody = `Your estimate acceptance is confirmed. Order #${orderNumber} has been scheduled with ${providerUser?.comp_name || providerUser?.name || "your provider"}.`;

        await sendNotification({
          user: providerId,
          to_id: orderUserId,
          type: "order",
          order: newOrder._id,
          title: custTitle,
          description: custBody,
          fcmtoken: customerUser?.fcmtoken || "",
          email: customerUser?.email || lead.customerInfo?.email || "",
          isImportant: true,
          metadata: {
            kind: "order_created",
            orderId: newOrder._id.toString(),
            orderNumber,
            leadId: lead._id.toString(),
            leadNumber: lead.leadNumber,
          },
        });
      } catch (custNotifErr) {
        logger.warn("Failed to notify customer of confirmed order:", custNotifErr);
      }

      if (io) {
        const payload = {
          leadId: lead._id,
          leadNumber: lead.leadNumber,
          orderId: newOrder._id,
          orderNumber,
          customerName: lead.customerInfo.name,
          totalPrice: orderTotal,
        };

        const providerSocketId = connectedUsers?.get(providerId.toString());
        const providerTarget = providerSocketId || `user_${providerId.toString()}`;

        io.to(providerTarget).emit("direct_lead_accepted", payload);
        io.to(providerTarget).emit("order_created", newOrder);
        io.to(providerTarget).emit("update-request-renter", {
          success: true,
          order: newOrder,
          orderId: newOrder._id.toString(),
          navigate: false,
          title: "Direct Lead Converted",
          message: `${lead.customerInfo.name} accepted your quote.`,
        });
        io.to(providerTarget).emit("leads:count_update", { type: "decrement" });

        // Also notify customer socket
        const customerSocketId = connectedUsers?.get(orderUserId.toString());
        const customerTarget = customerSocketId || `user_${orderUserId.toString()}`;

        io.to(customerTarget).emit("update-request-rentee", {
          success: true,
          order: newOrder,
          orderId: newOrder._id.toString(),
          title: "Quote Accepted",
          message: "Your estimate has been accepted and order created.",
        });
        io.to(customerTarget).emit("quotes:count_update", { type: "decrement" });
      }

      // 4. SMS Confirmation to Customer & Provider on Estimate Acceptance
      try {
        const rawFrontendBase =
          config.get("redirectFrontendUrl") ||
          config.get("redirectUrl") ||
          "https://binsapp.ai";
        const frontendBase =
          rawFrontendBase.includes("localhost") || rawFrontendBase.includes("127.0.0.1")
            ? "https://binsapp.ai"
            : rawFrontendBase;

        const providerName =
          providerUser?.comp_name || providerUser?.name || "your provider";

        // (A) SMS to Customer
        const customerPhone =
          lead.customerInfo?.phone || customerUser?.phone || "";
        if (customerPhone) {
          const trackLink = `${frontendBase}/orders/track`;
          const custSmsBody = `BINS APP: Your estimate #${lead.leadNumber} with ${providerName} is confirmed! Order #${orderNumber} has been scheduled. Track order: ${trackLink}`;
          await sendSMS({
            to: customerPhone,
            body: custSmsBody,
            type: "estimate_accepted",
            metadata: { leadId: lead._id.toString(), orderId: newOrder._id.toString(), role: "customer" },
          }).catch((err) =>
            logger.warn("Failed to send order confirmation SMS to customer:", err)
          );
        }

        // (B) SMS to Provider
        if (providerUser?.phone) {
          const provSmsBody = `BINS APP: Great news! ${lead.customerInfo.name} accepted your $${orderTotal} estimate. Order #${orderNumber} is assigned to you. View at: ${frontendBase}/renter`;
          await sendSMS({
            to: providerUser.phone,
            body: provSmsBody,
            type: "estimate_accepted",
            metadata: { leadId: lead._id.toString(), orderId: newOrder._id.toString(), role: "provider" },
          }).catch((err) =>
            logger.warn("Failed to send estimate acceptance SMS to provider:", err)
          );
        }
      } catch (smsErr) {
        logger.warn("Estimate acceptance SMS dispatch error:", smsErr);
      }
    } catch (notifErr) {
      logger.warn("Failed to notify provider of accepted estimate:", notifErr);
    }

    return { lead, order: newOrder };
  }

  /**
   * Customer declines estimate
   */
  async declineEstimate(leadId, reason = "", ctx = {}) {
    const lead = await findLeadForAccess(leadId);
    assertLeadAccess(lead, ctx, ["customer", "link"]);
    if (!["pending", "estimate_sent"].includes(lead.status) || lead.acceptLockAt) {
      throw new BadRequestError(`Cannot decline an estimate in status '${lead.status}'.`);
    }

    lead.status = "declined";
    lead.estimate.respondedAt = new Date();
    if (reason) {
      lead.placementNotes = `${lead.placementNotes || ''} [Customer Declined: ${reason}]`.trim();
    }
    await lead.save();

    try {
      const providerUser = await User.findById(lead.provider);
      const title = `Estimate Declined: ${lead.leadNumber}`;
      const description = `Customer ${lead.customerInfo.name} declined the estimate for ${lead.leadNumber}.`;

      await sendNotification({
        user: lead.customer || lead.provider,
        to_id: lead.provider,
        type: "provider_lead",
        title,
        description,
        fcmtoken: providerUser?.fcmtoken || "",
        email: providerUser?.email || "",
        isImportant: false,
        metadata: {
          kind: "estimate_declined",
          leadId: lead._id.toString(),
          leadNumber: lead.leadNumber,
        },
      });

      if (io) {
        const payload = {
          leadId: lead._id,
          leadNumber: lead.leadNumber,
          customerName: lead.customerInfo.name,
        };

        const providerSocketId = connectedUsers?.get(lead.provider.toString());
        const providerTarget = providerSocketId || `user_${lead.provider.toString()}`;

        io.to(providerTarget).emit("provider_lead_declined", payload);
        io.to(providerTarget).emit("leads:count_update", { type: "decrement" });
      }
    } catch (err) {
      logger.warn("Failed to notify provider of declined estimate:", err);
    }

    return lead;
  }


  /**
   * Provider manually creates a lead (Direct entry, Phone inquiry, Profile view, Referral)
   */
  async createProviderManualLead({
    providerId,
    customerId = null,
    customerInfo,
    serviceType = "Dumbster",
    dumpsterSize = "20",
    projectType = "General Cleanout",
    startDate = null,
    numDays = 3,
    placementNotes = "",
    drivewayProtection = true,
    source = "from_provider",
    initialEstimate = null,
    autoCreateCustomer = true,
    unitId = null,
  }) {
    if (!providerId) {
      throw new BadRequestError("Provider ID is required.");
    }

    const provider = await User.findById(providerId);
    if (!provider) {
      throw new NotFoundError("Provider account not found.");
    }

    if (!provider.accountId_verified) {
      throw new BadRequestError(
        "Connect your Stripe payout account first before creating leads."
      );
    }

    const requestedService = serviceType || "Dumbster";
    if (requestedService === "Dumbster" || requestedService === "Porta Potty") {
      const unitFilter =
        requestedService === "Porta Potty"
          ? { user: provider._id, portaPotty: { $ne: null } }
          : { user: provider._id, dumbster: { $ne: null } };
      const allServiceUnits = await Dustbin.find(unitFilter)
        .select("verify rejected status")
        .lean();
      const activeServiceUnits = allServiceUnits.filter(
        (b) =>
          b.verify === true &&
          !b.rejected &&
          !["deactive", "inactive"].includes(String(b.status || "").toLowerCase())
      );
      if (activeServiceUnits.length === 0) {
        const unitLabel = requestedService === "Porta Potty" ? "Porta Potty unit" : "dumpster bin";
        if (allServiceUnits.length === 0) {
          throw new BadRequestError(
            `Create a ${unitLabel} in Equipment first before creating ${
              requestedService === "Porta Potty" ? "Porta Potty" : "Dumpster Rental"
            } leads.`
          );
        }
        const hasPending = allServiceUnits.some((b) => !b.verify && !b.rejected);
        if (hasPending) {
          throw new BadRequestError(
            `Your ${unitLabel} is currently waiting for admin approval. Please wait or contact admin.`
          );
        }
        throw new BadRequestError(
          `You have no active approved ${unitLabel}s. Update your listing in Equipment or contact admin.`
        );
      }
    } else if (requestedService === "Tree Removal") {
      const treeProfile = await TreeRemoval.findOne({ userId: provider._id }).lean();
      const rawSt = String(treeProfile?.status || "").toLowerCase().trim();
      const isApproved =
        treeProfile?.approved === true ||
        ["approved", "active", "verified"].includes(rawSt);
      if (!isApproved) {
        if (!treeProfile || (!rawSt && !treeProfile.Tree_removal_license && !treeProfile.COI)) {
          throw new BadRequestError(
            "You are not licensed for Tree Services yet. Apply and upload your Tree Services license first."
          );
        }
        if (rawSt === "rejected") {
          throw new BadRequestError(
            "Your Tree Services application was rejected. Re-apply or contact admin."
          );
        }
        throw new BadRequestError(
          "Your Tree Services application is currently waiting for admin approval. Please wait or contact admin."
        );
      }
    } else if (requestedService === "Junk Removal") {
      const junkEligibility = await getOperatorJunkEligibility(provider);
      if (!junkEligibility.eligible) {
        if (junkEligibility.reason === "rejected") {
          throw new BadRequestError(
            "Your Junk Removal application was rejected. Re-apply or contact admin."
          );
        }
        if (junkEligibility.reason === "pending") {
          throw new BadRequestError(
            "Your Junk Removal application is currently waiting for admin approval. Please wait or contact admin."
          );
        }
        if (!junkEligibility.hasInsuranceFile) {
          throw new BadRequestError(
            "Upload your Certificate of Insurance (COI) with active verified bins (or apply for Junk Removal) first."
          );
        }
        throw new BadRequestError(
          "Active verified bins and an insurance file (or an approved Junk Removal application) are required for Junk Removal."
        );
      }
    }

    let customerUser = null;
    if (customerId) {
      customerUser = await User.findById(customerId);
    }

    const rawPhone = customerInfo?.phone ? String(customerInfo.phone).trim() : "";
    const cleanPhone = rawPhone ? normalizePhone(rawPhone) : "";
    const cleanEmail = customerInfo?.email ? String(customerInfo.email).trim().toLowerCase() : "";

    if (!customerUser && (cleanPhone || cleanEmail)) {
      const variants = cleanPhone ? phoneLookupVariants(cleanPhone) : [];
      if (variants.length > 0) {
        customerUser = await User.findOne({ phone: { $in: variants } });
      }
      if (!customerUser && cleanEmail) {
        customerUser = await User.findOne({ email: cleanEmail });
      }
    }

    // Auto-create customer if does not exist
    if (!customerUser && autoCreateCustomer && customerInfo?.name && cleanPhone) {
      try {
        customerUser = new User({
          name: customerInfo.name.trim(),
          email: cleanEmail || undefined,
          phone: cleanPhone,
          comp_name: customerInfo.comp_name || "",
          address: customerInfo.address || "",
          city: customerInfo.city || "",
          state: customerInfo.state || "",
          zip: customerInfo.zip || "",
          role: "rentee",
          status: "online",
        });
        await customerUser.save();

        const frontendUrl = process.env.FRONTEND_URL || "http://localhost:3000";
        const loginUrl = `${frontendUrl}/auth`;
        const providerTitle = provider.comp_name || provider.name || "BINS Dumpster";

        // Direct SMS
        const smsBody = `Hello ${customerUser.name}, your account has been registered by ${providerTitle} on BINS Dumpster! Log in here: ${loginUrl} using phone ${cleanPhone}.`;
        sendSMS({ to: cleanPhone, body: smsBody }).catch((err) =>
          logger.warn("Manual lead customer SMS failed:", err)
        );

        // Welcome Email
        if (cleanEmail) {
          const html = `
            <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 20px; border: 1px solid #e2e8f0; border-radius: 12px; background: #ffffff;">
              <h2 style="color: #047857;">Welcome to BINS Dumpster</h2>
              <p>Hello <strong>${customerUser.name}</strong>,</p>
              <p>Your service provider <strong>${providerTitle}</strong> has created a new service request and customer account for you.</p>
              <div style="background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 8px; padding: 12px; margin: 16px 0;">
                <p style="margin: 0 0 4px; font-size: 13px;">Login Phone: <strong>${cleanPhone}</strong></p>
                ${cleanEmail ? `<p style="margin: 0; font-size: 13px;">Login Email: <strong>${cleanEmail}</strong></p>` : ''}
              </div>
              <p><a href="${loginUrl}" style="background: #059669; color: #fff; padding: 10px 20px; border-radius: 6px; text-decoration: none; font-weight: bold; display: inline-block;">Log In To Customer Portal</a></p>
            </div>
          `;
          sendAdminEmailToUser(cleanEmail, `New Account Created by ${providerTitle}`, true, html).catch((err) =>
            logger.warn("Manual lead customer email failed:", err)
          );
        }
      } catch (err) {
        logger.warn("Auto customer creation in manual lead failed:", err);
      }
    }

    const finalCustomerInfo = {
      name: customerInfo?.name || customerUser?.name || "Customer",
      email: cleanEmail || customerUser?.email || "pending@bins.app",
      phone: cleanPhone || customerUser?.phone || "",
      address: customerInfo?.address || customerUser?.address || "",
      city: customerInfo?.city || customerUser?.city || "",
      state: customerInfo?.state || customerUser?.state || "",
      zip: customerInfo?.zip || customerUser?.zip || "",
      coordinates: customerInfo?.coordinates || undefined,
    };

    const hasEstimate = Boolean(Number(initialEstimate?.estimatedPrice || 0) > 0);
    const status = hasEstimate ? "estimate_sent" : "pending";

    // Optional: one of the provider's own APPROVED units (dumpster / porta potty).
    let unit = null;
    if (unitId && mongoose.Types.ObjectId.isValid(String(unitId))) {
      unit = await Dustbin.findOne({
        _id: unitId,
        user: provider._id,
        verify: true,
        rejected: { $ne: true },
      })
        .populate("dumbster", "size")
        .lean();
      if (!unit) {
        throw new BadRequestError("Pick one of your own approved units.");
      }
    }

    const lead = new ProviderLead({
      provider: provider._id,
      customer: customerUser?._id || null,
      unit: unit?._id || null,
      customerInfo: finalCustomerInfo,
      serviceType: serviceType || "Dumbster",
      dumpsterSize: String(unit?.dumbster?.size || dumpsterSize || "20"),
      projectType: projectType || "General Cleanout",
      startDate: startDate ? new Date(startDate) : null,
      numDays: Number(numDays || 3),
      placementNotes: String(placementNotes || "").trim(),
      drivewayProtection: Boolean(drivewayProtection),
      status,
      source: source && source !== "provider_profile" ? source : "from_provider",
      createdBy: "owner",
      estimate: hasEstimate
        ? {
            estimatedPrice: Number(initialEstimate.estimatedPrice),
            includedTons: Number(initialEstimate.includedTons || 2),
            rentalDays: Number(initialEstimate.rentalDays || numDays || 3),
            extraDayPrice: Number(initialEstimate.extraDayPrice || 20),
            overagePerTon: Number(initialEstimate.overagePerTon || 75),
            deliveryFee: Number(initialEstimate.deliveryFee || 0),
            validUntil: initialEstimate.validUntil
              ? new Date(initialEstimate.validUntil)
              : new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
            providerNotes: String(initialEstimate.providerNotes || "").trim(),
            sentAt: new Date(),
          }
        : undefined,
    });

    await lead.save();

    // Socket notification
    try {
      io.to(`user_${provider._id.toString()}`).emit("new_provider_lead", lead);
      io.to(`user_${provider._id.toString()}`).emit("leads:count_update", { type: "increment" });
    } catch (sockErr) {
      logger.warn("Socket event for manual lead failed:", sockErr);
    }

    return lead;
  }

}

export default new ProviderLeadsService();
