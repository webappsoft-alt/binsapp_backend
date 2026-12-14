import mongoose from "mongoose";

/**
 * One saved AI photo quote (junk or tree). The server keeps its own copy of
 * what the AI decided, so a booking can be checked against it instead of
 * trusting what the app says about price and manual review.
 */
const aiQuoteAnalysisSchema = new mongoose.Schema(
  {
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
      index: true,
    },
    serviceType: {
      type: String,
      enum: ["Junk Removal", "Tree Removal"],
      required: true,
    },
    source: { type: String, default: "app" }, // app | sales_agent
    sessionId: { type: String, default: null },
    imageUrls: { type: [String], default: [] },
    region: { type: String, default: "global" },
    aiQuote: { type: Number, default: null },
    confidence: { type: Number, default: null },
    requiresManualReview: { type: Boolean, default: true },
    reasons: { type: [String], default: [] },
    result: { type: mongoose.Schema.Types.Mixed, default: null },
    // A booking can use this quote until then.
    expiresAt: { type: Date, required: true },
    usedByOrderIds: {
      type: [mongoose.Schema.Types.ObjectId],
      ref: "Order",
      default: [],
    },
  },
  { timestamps: true },
);

// Old records are cleaned up after 90 days.
aiQuoteAnalysisSchema.index(
  { createdAt: 1 },
  { expireAfterSeconds: 90 * 24 * 60 * 60 },
);

const AiQuoteAnalysis = mongoose.model("AiQuoteAnalysis", aiQuoteAnalysisSchema);
export default AiQuoteAnalysis;
