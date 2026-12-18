import mongoose from "mongoose";

const { Schema, model } = mongoose;

/**
 * Chat between a provider (operator) and one of their hired drivers.
 * Drivers are SubUserDetail records, not Users, so this lives apart from the
 * customer Conversation/Message chat. One thread = (operator, driver).
 * BINS admins can read every thread and reply (from: "admin").
 */
const driverChatMessageSchema = new Schema(
  {
    operator: { type: Schema.Types.ObjectId, ref: "User", required: true, index: true },
    driver: { type: Schema.Types.ObjectId, ref: "SubUserDetail", required: true, index: true },
    from: { type: String, enum: ["driver", "operator", "admin"], required: true },
    // Who sent it when from is "operator" or "admin" (a User id).
    senderUser: { type: Schema.Types.ObjectId, ref: "User", default: null },
    // Text, or the caption-less body of a photo / file message (then empty).
    content: { type: String, default: "", trim: true, maxlength: 4000 },
    type: { type: String, enum: ["text", "image", "file"], default: "text" },
    // Photo or document sent over the chat socket upload (our storage bucket only).
    attachment: {
      url: String,
      filename: String,
      mimetype: String,
      size: Number,
    },
    // Sender deleted it: kept as "This message was deleted" for both sides.
    isDeleted: { type: Boolean, default: false },
    deletedAt: { type: Date, default: null },
    // Optional: the order the message is about.
    order: { type: Schema.Types.ObjectId, ref: "Order", default: null },
    readByDriver: { type: Boolean, default: false },
    readByOperator: { type: Boolean, default: false },
  },
  { timestamps: true },
);

driverChatMessageSchema.index({ operator: 1, driver: 1, createdAt: -1 });

const DriverChatMessage = model("DriverChatMessage", driverChatMessageSchema);

export default DriverChatMessage;
