import mongoose from "mongoose";

const distributorTransactionSchema = new mongoose.Schema(
  {
    distributor: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Distributor",
      required: true,
      index: true
    },
    type: {
      type: String,
      enum: ["EARNING", "PAYOUT", "DEDUCTION", "SPLIT_SETTLEMENT"],
      required: true
    },
    gateway: {
      type: String,
      default: ""
    },
    amount: {
      type: Number,
      required: true
    },
    order: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Order"
    },
    referenceId: {
      type: String,
      default: ""
    },
    note: {
      type: String,
      default: ""
    },
    proofImage: {
      type: String,
      default: ""
    }
  },
  { timestamps: true }
);

distributorTransactionSchema.index({ distributor: 1, createdAt: -1 });

export default mongoose.models.DistributorTransaction ||
  mongoose.model("DistributorTransaction", distributorTransactionSchema);
