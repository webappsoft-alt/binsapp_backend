import { Schema, model } from "mongoose";


const transactionSchema = new Schema({
    user: {
        type: Schema.Types.ObjectId,
        ref: 'User',
    },
    order: {
        type: Schema.Types.ObjectId,
        ref: 'Order',
    },
    amount: {
        type: Number,
        default: 0,
    },
    type: {
        type: String,
        enum: ['credit', 'debit'],
        required: true,
    },
    stripePaymentIntentId: {
        type: String,
    },
    // true only for wallet top-up credits; used by the unique index below.
    walletTopUp: {
        type: Boolean,
    },
    metadata: {
        type: Schema.Types.Mixed,
        default: {},
    },
}, {
    timestamps: true,
});
// One wallet credit per Stripe top-up payment.
transactionSchema.index(
    { stripePaymentIntentId: 1 },
    { unique: true, partialFilterExpression: { walletTopUp: true } },
);
const TransactionModel = model("Transaction", transactionSchema);
export default TransactionModel;