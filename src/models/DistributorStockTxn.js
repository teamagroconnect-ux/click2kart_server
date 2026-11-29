import mongoose from "mongoose";

const distributorStockTxnSchema = new mongoose.Schema(
  {
    distributor: { type: mongoose.Schema.Types.ObjectId, ref: "Distributor", required: true, index: true },
    product: { type: mongoose.Schema.Types.ObjectId, ref: "Product", required: true },
    variantSku: { type: String, default: "" },
    type: { type: String, enum: ["PURCHASED", "SOLD", "RESTOCKED"], required: true },
    quantity: { type: Number, required: true },
    before: { type: Number, required: true },
    after: { type: Number, required: true },
    refType: { type: String, enum: ["PURCHASE_ORDER", "ORDER"], default: "ORDER" },
    refId: { type: String, default: "" },
    note: { type: String, default: "" }
  },
  { timestamps: true }
);

distributorStockTxnSchema.index({ distributor: 1, createdAt: -1 });

export default mongoose.models.DistributorStockTxn || mongoose.model("DistributorStockTxn", distributorStockTxnSchema);
