import { Schema, model } from "mongoose";
import { trimOrderSnapshot } from "../utils/publicUserFields.js";

const orderTimelineSchema = new Schema(
  {
    order: {
      type: Schema.Types.ObjectId,
      ref: "Order",
      required: true,
    },
    orderDeatil: {
      type: Schema.Types.Mixed,
      required: true,
    },
    message: {
      type: String,
      required: true,
    },
    // Role-specific timeline copy. `message` stays as the neutral/admin fallback
    // for old entries and non-role events (e.g. webhook writes).
    customerMessage: {
      type: String,
      default: "",
    },
    operatorMessage: {
      type: String,
      default: "",
    },
  },
  {
    timestamps: true,
  },
);

// Snapshots are shown to both the customer and the provider: never store
// either party's whole User record (Stripe ids, EIN, balances, login security...).
orderTimelineSchema.pre("validate", function trimSnapshot(next) {
  if (this.orderDeatil && typeof this.orderDeatil === "object") {
    this.orderDeatil = trimOrderSnapshot(this.orderDeatil);
  }
  next();
});

const OrderTimeline = model("OrderTimeline", orderTimelineSchema);
export default OrderTimeline;
