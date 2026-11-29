import mongoose from "mongoose";

const distributorInventorySchema = new mongoose.Schema(
  {
    distributor: { type: mongoose.Schema.Types.ObjectId, ref: "Distributor", required: true, index: true },
    product: { type: mongoose.Schema.Types.ObjectId, ref: "Product", required: true, index: true },
    variantSku: { type: String, default: "", trim: true },
    stock: { type: Number, default: 0, min: 0 },
    totalPurchased: { type: Number, default: 0, min: 0 },
    totalSold: { type: Number, default: 0, min: 0 },
    lastRestockedAt: { type: Date }
  },
  { timestamps: true }
);

distributorInventorySchema.index({ distributor: 1, product: 1, variantSku: 1 }, { unique: true });

export default mongoose.models.DistributorInventory || mongoose.model("DistributorInventory", distributorInventorySchema);
