import mongoose from "mongoose";

const orderSchema = new mongoose.Schema(
  {
    user: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },
    to_id: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
    },
    dumbster: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Dumbster",
    },
    junkRemoval: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "JunkRemoval",
    },
    treeRemoval: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "TreeRemoval",
    },
    portaPotty: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "PortaPotty",
    },
    images: {
      type: [String],
      default: [],
    },
    service_type: {
      type: String,
      enum: ["Dumbster", "Junk Removal", "Tree Removal", "Porta Potty"],
      default: "Dumbster",
    },
    company: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Company",
      default: null,
    },
    dustbin: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Dustbin",
    },
    start_date: Date,
    end_date: Date,
    num_days: {
      type: Number,
      default: 0,
    },
    price: {
      type: Number,
      default: 0,
    },
    amount: {
      type: Number,
      default: 0,
    },
    location: {
      type: {
        type: String,
        enum: ["Point"],
      },
      coordinates: {
        type: [Number],
      },
    },
    category: {
      type: String,
      default: "",
    },
    subCategory: {
      type: String,
      default: "",
    },
    address: String,
    paymentId: String,
    payment_type: {
      type: String,
      enum: ["stripe", "wallet", "invoice", "card"],
      default: "stripe",
    },
    driveaway: {
      type: Boolean,
      default: false,
    },
    cancelation: {
      type: Boolean,
      default: false,
    },
    cancelation_request: {
      type: Boolean,
      default: false,
    },
    transferId: String,
    // Provider payout state for completed card orders (see utils/providerPayout.js).
    payout: {
      status: { type: String, enum: ["paid", "failed", "retrying", "awaiting_invoice", null], default: null },
      reason: { type: String, default: "" },
      attempts: { type: Number, default: 0 },
      lastAttemptAt: { type: Date, default: null },
      paidAt: { type: Date, default: null },
    },
    dropoffimage: String,
    transfer: {
      type: Boolean,
      default: false,
    },
    onway: {
      type: Boolean,
      default: false,
    },
    status: {
      type: String,
      default: "pending",
      enum: ["pending", "accepted", "completed", "cancelled"],
    },
    source: {
      type: String,
      enum: ["marketplace", "direct_lead", "commercial", "sales_agent"],
      default: "marketplace",
      index: true,
    },
    leadId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "ProviderLead",
      default: null,
    },
    leadNumber: {
      type: String,
      default: "",
    },
    proofOfWorkStatus: {
      type: String,
      enum: ["accepted", "rejected"],
    },
    refunded: {
      type: Boolean,
      default: false,
    },
    // Soft delete: admin "Delete order" keeps the record for history (Orders → Deleted tab).
    isDeleted: { type: Boolean, default: false, index: true },
    deletedAt: { type: Date, default: null },
    deletedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
    userIds: [
      {
        type: mongoose.Schema.Types.ObjectId,
        ref: "User",
      },
    ],
    rentee_rating: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Rating",
    },
    renter_rating: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Rating",
    },
    renteeRate: {
      type: Boolean,
      default: false,
    },
    renterRate: {
      type: Boolean,
      default: false,
    },
    rejected_by: [
      {
        type: mongoose.Schema.Types.ObjectId,
        ref: "User",
      },
    ],
    accepted_by: [
      {
        type: mongoose.Schema.Types.ObjectId,
        ref: "User",
      },
    ],
    createdAt: {
      type: Date,
      default: Date.now,
      index: true,
    },
    materialInformation: String,
    insurance: String,
    image: String,
    time: [String],
    assignOrder: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "AssignOrder",
      default: null,
    },
    readyToPickup: {
      type: Boolean,
      default: false,
    },
    extra: {
      type: Number,
      default: 0,
    },
    total_price: {
      type: Number,
      default: 0,
    },
    placementLocation: {
      type: String,
    },
    placementNote: {
      type: String,
    },
    placementPhotos: {
      type: [String],
      default: [],
    },
    drivewaySurfaceType: {
      type: String,
      enum: ["concrete", "asphalt", "gravel", "dirt", "grass", "other", ""],
      default: "",
    },
    gateAccessCode: {
      type: String,
      default: "",
    },
    accessInstructions: {
      type: String,
      default: "",
    },
    obstaclesNotes: {
      type: String,
      default: "",
    },
    contactPreference: {
      type: String,
      enum: ["call", "text", "none", "", "call_on_arrival"],
      default: "",
    },
    specialInstructions: {
      type: String,
      default: "",
    },
    deliveryWorkflow: {
      assignedDriver: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "SubUserDetail",
        default: null,
      },
      assignedDriverType: {
        type: String,
        enum: ["driver", "self"],
        default: "driver",
      },
      assignedDriverName: {
        type: String,
        default: "",
      },
      assignedDriverPhone: {
        type: String,
        default: "",
      },
      assignedAt: {
        type: Date,
        default: null,
      },
      dispatchedAt: {
        type: Date,
        default: null,
      },
      enRouteAt: {
        type: Date,
        default: null,
      },
      arrivedAt: {
        type: Date,
        default: null,
      },
      arrivalLocation: {
        type: {
          type: String,
          enum: ["Point"],
          default: "Point",
        },
        coordinates: {
          type: [Number],
        },
      },
      deliveryPhotos: {
        type: [String],
        default: [],
      },
      deliveryNotes: {
        type: String,
        default: "",
      },
      unitNumber: {
        type: String,
        default: "",
      },
      deliveredAt: {
        type: Date,
        default: null,
      },
      status: {
        type: String,
        enum: [
          "unassigned",
          "assigned",
          "dispatched",
          "en_route",
          "arrived",
          "delivered",
          "completed",
        ],
        default: "unassigned",
      },
    },
    pickupWorkflow: {
      assignedDriver: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "SubUserDetail",
        default: null,
      },
      assignedDriverType: {
        type: String,
        enum: ["driver", "self"],
        default: "driver",
      },
      assignedDriverName: {
        type: String,
        default: "",
      },
      assignedDriverPhone: {
        type: String,
        default: "",
      },
      requestedAt: {
        type: Date,
        default: null,
      },
      requestedBy: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "User",
        default: null,
      },
      requestedByName: {
        type: String,
        default: "",
      },
      requestedByRole: {
        type: String,
        default: "Superintendent",
      },
      requestType: {
        type: String,
        enum: ["routine", "early_pickup", "final_pickup", "swap"],
        default: "routine",
      },
      requestNotes: {
        type: String,
        default: "",
      },
      assignedAt: {
        type: Date,
        default: null,
      },
      dispatchedAt: {
        type: Date,
        default: null,
      },
      enRouteAt: {
        type: Date,
        default: null,
      },
      arrivedAt: {
        type: Date,
        default: null,
      },
      arrivalLocation: {
        type: {
          type: String,
          enum: ["Point"],
          default: "Point",
        },
        coordinates: {
          type: [Number],
        },
      },
      beforePickupPhotos: {
        type: [String],
        default: [],
      },
      afterPickupPhotos: {
        type: [String],
        default: [],
      },
      issues: [
        {
          issueType: { type: String, default: "" },
          notes: { type: String, default: "" },
          photos: { type: [String], default: [] },
          reportedAt: { type: Date, default: Date.now },
        },
      ],
      pickupNotes: {
        type: String,
        default: "",
      },
      pickedUpAt: {
        type: Date,
        default: null,
      },
      status: {
        type: String,
        enum: [
          "none",
          "ready",
          "assigned",
          "dispatched",
          "en_route",
          "arrived",
          "picked_up",
          "completed",
        ],
        default: "none",
      },
    },
    swapWorkflow: {
      existingUnitPhotos: {
        type: [String],
        default: [],
      },
      replacementUnitNumber: {
        type: String,
        default: "",
      },
      replacementPhotos: {
        type: [String],
        default: [],
      },
      swapNotes: {
        type: String,
        default: "",
      },
      completedAt: {
        type: Date,
        default: null,
      },
    },
    orderNumber: {
      type: String,
    },
    quantity: {
      type: Number,
      default: 1,
    },
    isAdminSeen: {
      type: Boolean,
      default: false,
    },
    proofOfWorkDone: {
      type: [String],
      default: [],
    },
    metadata: {
      type: mongoose.Schema.Types.Mixed,
      default: {},
    },
    extended_days: {
      type: Number,
      default: 0,
    },
    extended_price: {
      type: Number,
      default: 0,
    },
    new_end_date: {
      type: Date,
      default: null,
    },
    extended_paymentId: {
      type: String,
      default: null,
    },
    reason: {
      type: String,
      default: "",
    },

    // --- Commercial / builder portal (only set when `company` is present) ---
    jobSite: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "JobSites",
      default: null,
    },
    commercialSize: {
      // Dumpster yards + porta/junk/tree commercial unit keys (builder offers).
      type: String,
      enum: [
        "10",
        "15",
        "20",
        "30",
        "40",
        "standard",
        "ada",
        "flushable",
        "sink_station",
        "handwash",
        "truck_load",
        "half_load",
        "full_load",
        "custom",
        "removal",
        "trimming",
        "stump",
        "debris_haul",
      ],
      default: undefined,
    },
    standardTons: { type: Number, default: null },
    additionalTons: { type: Number, default: 0 },
    additionalTonnagePrice: { type: Number, default: 0 },
    includedTons: { type: Number, default: null },
    overagePerTon: { type: Number, default: null },
    overageEnforced: { type: Boolean, default: false },
    actualWeight: { type: Number, default: null },
    scaleSlipImage: { type: String, default: null },
    weightRecordedAt: { type: Date, default: null },
    weightRecordedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },
    overageTons: { type: Number, default: 0 },
    overageAmount: { type: Number, default: 0 },
    // Sales tax added on top of the overage (0 while tax is off). See utils/tax.js.
    overageTax: { type: Number, default: 0 },
    overageStatus: {
      type: String,
      enum: ["none", "may_apply", "billed", "waived", "collected", "payment_failed"],
      default: "none",
    },
    // Mandatory temporary overage authorization (card dumpster orders).
    // Placed at provider accept (separate from the base rental charge) and
    // settled by the provider's Complete Job choice. See utils/overageHold.js.
    overageHold: {
      type: new mongoose.Schema(
        {
          status: {
            type: String,
            enum: [
              "active", // authorized, waiting for Complete Job choice
              "settling", // Complete Job in progress (lock)
              "released", // no overage — whole hold released
              "settled", // overage collected, unused part released
              "payment_failed", // collection failed — needs follow-up
              "expired", // authorization lapsed and could not be renewed
            ],
            default: "active",
          },
          paymentId: { type: String, default: null },
          paymentMethodId: { type: String, default: null },
          amount: { type: Number, default: 0 },
          sizeKey: { type: String, default: "" },
          heavy: { type: Boolean, default: false },
          authorizedAt: { type: Date, default: null },
          // Card network deadline for this authorization (Stripe capture_before).
          expiresAt: { type: Date, default: null },
          // True when Stripe granted an extended (up to ~30 day) authorization.
          extendedAuth: { type: Boolean, default: false },
          // "base_card" = same card as the rental payment; "wallet_checkout" =
          // separate card authorized at checkout for a wallet-paid rental.
          source: { type: String, default: "base_card" },
          reauthCount: { type: Number, default: 0 },
          reauthFailedAt: { type: Date, default: null },
          // Last failed renewal attempt; a failed card is retried once a day
          // (not hourly) to respect card-network retry limits.
          lastReauthAttemptAt: { type: Date, default: null },
          completionMode: {
            type: String,
            enum: ["no_overage", "overage", null],
            default: null,
          },
          capturedAmount: { type: Number, default: 0 },
          extraChargeAmount: { type: Number, default: 0 },
          extraChargePaymentId: { type: String, default: null },
          unpaidAmount: { type: Number, default: 0 },
          // Card that paid the part above the hold when it was not the hold card.
          extraChargePaymentMethodId: { type: String, default: null },
          // Balance after a failed collection (utils/overageBalance.js):
          // paid by the customer ("Pay balance"), retried / marked paid / waived by admin.
          balancePaidAmount: { type: Number, default: 0 },
          balancePaymentId: { type: String, default: null },
          waivedAmount: { type: Number, default: 0 },
          balanceResolution: {
            type: String,
            enum: [null, "customer_paid", "admin_retry", "marked_paid", "waived"],
            default: null,
          },
          balanceResolvedAt: { type: Date, default: null },
          balanceResolvedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
          balanceNote: { type: String, default: "" },
          releasedAt: { type: Date, default: null },
          settledAt: { type: Date, default: null },
          failureMessage: { type: String, default: "" },
        },
        { _id: false },
      ),
      default: undefined,
    },
    // Overage hold could not be renewed (or needs the customer's bank
    // authentication). The rental stays active; the customer is asked to fix
    // it from the order page. See utils/overageHold.js.
    paymentAttention: {
      type: new mongoose.Schema(
        {
          active: { type: Boolean, default: false },
          reason: {
            type: String,
            enum: ["hold_renewal_failed", "authentication_required", null],
            default: null,
          },
          since: { type: Date, default: null },
          message: { type: String, default: "" },
          lastNotifiedAt: { type: Date, default: null },
          notifyCount: { type: Number, default: 0 },
          resolvedAt: { type: Date, default: null },
          // "card_updated" | "renewed" | "settled" | "closed"
          resolution: { type: String, default: "" },
        },
        { _id: false },
      ),
      default: undefined,
    },
    // Wallet-paid dumpster rental: card checked and saved at checkout
    // (Stripe SetupIntent, no money held). The overage hold is placed on this
    // card when the provider accepts. See utils/overageHold.js.
    overageCard: {
      type: new mongoose.Schema(
        {
          paymentMethodId: { type: String, default: null },
          customerId: { type: String, default: null },
          setupIntentId: { type: String, default: null },
          checkedAt: { type: Date, default: null },
        },
        { _id: false },
      ),
      default: undefined,
    },
    reAssign: {
      type: Boolean,
      default: false,
    },
    companyPaymentMethod: {
      type: String,
      enum: ["card", "invoice"],
      default: undefined,
    },
    billingRecord: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "BillingRecord",
      default: null,
    },
    surcharges: [
      {
        type: {
          type: String,
          enum: [
            "contamination",
            "special_item",
            "dry_run",
            "relocation",
            "other",
          ],
          default: "other",
        },
        title: { type: String, required: true },
        description: { type: String, default: "" },
        amount: { type: Number, required: true, min: 0 },
        images: [{ type: String }],
        status: {
          type: String,
          enum: ["billed", "waived", "pending"],
          default: "billed",
        },
        addedBy: {
          type: mongoose.Schema.Types.ObjectId,
          ref: "User",
          default: null,
        },
        addedAt: { type: Date, default: Date.now },
      },
    ],
    totalSurcharges: { type: Number, default: 0 },
    perDiemRateSnapshot: { type: Number, default: null },
    // Swap linkage: pickup order <-> new drop-off order
    swapRequest: {
      status: {
        type: String,
        enum: [
          "none",
          "requested",
          "accepted",
          "dispatched",
          "completed",
          "cancelled",
        ],
        default: "none",
      },
      requestedSize: {
        type: String,
        enum: ["10", "15", "20", "30", "40"],
        default: undefined,
      },
      sameSize: { type: Boolean, default: true },
      windowStart: { type: Date, default: null },
      windowEnd: { type: Date, default: null },
      linkedPickupOrder: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "Order",
        default: null,
      },
      linkedDropoffOrder: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "Order",
        default: null,
      },
      requestedBy: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "User",
        default: null,
      },
      requestedAt: { type: Date, default: null },
      notes: { type: String, default: "" },
    },
    orderKind: {
      type: String,
      enum: ["standard", "swap_pickup", "swap_dropoff"],
      default: "standard",
    },
    builderOffer: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "BuilderOffer",
      default: null,
      index: true,
    },
    builderOfferAllocation: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "BuilderOfferAllocation",
      default: null,
    },
    loadSequenceNumber: {
      type: Number,
      default: 1,
      min: 1,
    },
    estimatedLoads: {
      type: Number,
      default: 1,
      min: 1,
    },
    awaitingPickupPayment: {
      type: Boolean,
      default: false,
    },
    pickupPaymentSettledAt: {
      type: Date,
      default: null,
    },
    pickupBillingRecord: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "BillingRecord",
      default: null,
    },
  },
  {
    timestamps: true,
  },
);

orderSchema.index({ location: "2dsphere" });
orderSchema.index({ to_id: 1, createdAt: -1 });
orderSchema.index({ to_id: 1, status: 1 });
orderSchema.index({ status: 1, _id: -1 });
orderSchema.index({ "paymentAttention.active": 1 }, { sparse: true });
orderSchema.index({ user: 1, _id: -1 });
orderSchema.index({ to_id: 1, _id: -1 });
orderSchema.index({ orderNumber: 1 });
orderSchema.index({ company: 1, _id: -1 });
orderSchema.index({ service_type: 1, _id: -1 });
orderSchema.index({ status: 1, createdAt: -1 });
orderSchema.index({ createdAt: -1 });
orderSchema.index({ status: 1, updatedAt: -1 });
orderSchema.index({ updatedAt: -1 });
orderSchema.index({ user: 1, status: 1, _id: -1 });
orderSchema.index({ company: 1, status: 1, _id: -1 });
orderSchema.index({ user: 1, status: 1, createdAt: -1 });
orderSchema.index({ company: 1, status: 1, createdAt: -1 });
orderSchema.index({ user: 1, status: 1, start_date: 1 });
orderSchema.index({ company: 1, status: 1, start_date: 1 });
orderSchema.index({ company: 1, createdAt: -1 });

/*
 * Deleted orders are hidden from every query by default (customer & provider apps, stats,
 * dashboards…). A query that mentions `isDeleted` itself, or passes the `withDeleted`
 * option (`.setOptions({ withDeleted: true })`), sees them — that's how the admin
 * Orders → Deleted tab and admin order details read them.
 */
const mentionsIsDeleted = (filter) => {
  if (!filter || typeof filter !== "object") return false;
  if (Object.prototype.hasOwnProperty.call(filter, "isDeleted")) return true;
  return ["$and", "$or", "$nor"].some(
    (k) => Array.isArray(filter[k]) && filter[k].some((f) => mentionsIsDeleted(f)),
  );
};

function hideDeleted() {
  if (this.getOptions?.().withDeleted) return;
  if (mentionsIsDeleted(this.getFilter())) return;
  this.where({ isDeleted: { $ne: true } });
}

for (const op of [
  "find",
  "findOne",
  "countDocuments",
  "count",
  "distinct",
  "findOneAndUpdate",
  "updateMany",
  "updateOne",
]) {
  orderSchema.pre(op, hideDeleted);
}

orderSchema.pre("aggregate", function hideDeletedAggregate() {
  if (this.options?.withDeleted) return;
  const pipeline = this.pipeline();
  if (pipeline.some((stage) => stage.$match && mentionsIsDeleted(stage.$match))) return;
  // $geoNear / $search / $vectorSearch must stay first.
  const first = pipeline[0] ? Object.keys(pipeline[0])[0] : null;
  const at = ["$geoNear", "$search", "$vectorSearch", "$searchMeta"].includes(first) ? 1 : 0;
  pipeline.splice(at, 0, { $match: { isDeleted: { $ne: true } } });
});

export default mongoose.model("Order", orderSchema);
