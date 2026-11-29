import mongoose from "mongoose";

const orderItemSchema = new mongoose.Schema(
  {
    product: { type: mongoose.Schema.Types.ObjectId, ref: "Product", required: true },
    name: { type: String, required: true },
    price: { type: Number, required: true },
    gst: { type: Number, required: true },
    quantity: { type: Number, required: true },
    lineTotal: { type: Number, required: true },
    variantSku: { type: String, default: "" }, // Phase 6 requirement
    attributes: { type: Map, of: String },
    image: { type: String, default: "" }
  },
  { _id: false }
);

const orderSchema = new mongoose.Schema(
  {
    type: { type: String, default: "ENQUIRY" },
    billId: { type: mongoose.Schema.Types.ObjectId, ref: "Bill" },
    customer: {
      id: { type: mongoose.Schema.Types.ObjectId, ref: "Customer" },
      name: { type: String, required: true },
      phone: { type: String, required: true },
      email: { type: String, default: "" }
    },
    items: { type: [orderItemSchema], required: true },
    totalEstimate: { type: Number, required: true },
    couponCode: { type: String, default: "" },
    couponDiscount: { type: Number, default: 0 },
    paymentMethod: { type: String, enum: ["CASH", "RAZORPAY", "MANUAL", "COD_20", "CREDIT"], default: "CASH" },
    deliveryChannel: { type: String, enum: ["DELHIVERY", "LOCAL_DELIVERY"], default: "DELHIVERY" },
    localDelivery: {
      status: { type: String, enum: ["PENDING", "ASSIGNED", "OUT_FOR_DELIVERY", "DELIVERED", "CANCELLED"], default: "PENDING" },
      assignedPerson: { type: String, default: "" },
      contactPhone: { type: String, default: "" },
      trackingNumber: { type: String, default: "" },
      notes: { type: String, default: "" },
      dispatchedAt: { type: Date },
      deliveredAt: { type: Date }
    },
    creditTxnId: { type: mongoose.Schema.Types.ObjectId, ref: "CreditLedger" },
    creditAmountUsed: { type: Number, default: 0 },
    splitPayment: {
      creditAmount: { type: Number, default: 0 },
      onlineAmount: { type: Number, default: 0 },
      onlineMethod: { type: String, enum: ["RAZORPAY", "MANUAL", "NONE"], default: "NONE" }
    },
    creditTerms: {
      tenureDays: { type: Number, default: 30 },
      autoPaySchedule: { type: String, enum: ["DAILY", "WEEKLY", "LUMP_SUM"], default: "WEEKLY" },
      weeklyDebitDay: { type: String, default: "MONDAY" },
      installmentCount: { type: Number, default: 4 },
      installmentAmount: { type: Number, default: 0 },
      nextDebitDate: { type: Date },
      installments: [{
        installmentNumber: { type: Number },
        dueDate: { type: Date },
        amount: { type: Number },
        status: { type: String, enum: ["PENDING", "PAID"], default: "PENDING" }
      }]
    },
    paymentStatus: { type: String, enum: ["PENDING", "PAYMENT_SUBMITTED", "PARTIAL", "PAID", "FAILED", "REFUNDED"], default: "PENDING" },
    razorpayOrderId: { type: String },
    razorpayPaymentId: { type: String },
    razorpaySignature: { type: String },
    splitDetails: {
      enabled: { type: Boolean, default: false },
      gateway: { type: String, default: "" },
      vendorId: { type: String, default: "" },
      distributorAmount: { type: Number, default: 0 },
      adminAmount: { type: Number, default: 0 },
      platformFeeAmount: { type: Number, default: 0 },
      platformFeePercent: { type: Number, default: 0 },
      transferId: { type: String, default: "" },
      settlementMode: { type: String, enum: ["ON_DELIVERY", "INSTANT"], default: "ON_DELIVERY" },
      status: { type: String, enum: ["NONE", "PENDING", "ON_HOLD", "SETTLED", "REVERSED", "FAILED"], default: "NONE" },
      settledAt: { type: Date },
      error: { type: String, default: "" }
    },
    refundId: { type: String, default: "" },
    refundStatus: { type: String, default: "" },
    codAdvancePercent: { type: Number, default: 0 },
    advancePaidAmount: { type: Number, default: 0 },
    codDueAmount: { type: Number, default: 0 },
    status: { 
      type: String, 
      enum: ["NEW", "PENDING_PAYMENT", "PENDING_CASH_APPROVAL", "PENDING_ADMIN_APPROVAL", "CONFIRMED", "PROCESSING", "PACKED", "SHIPPED", "OUT_FOR_DELIVERY", "DELIVERED", "CANCELLED", "RETURNED", "FULFILLED"], 
      default: "NEW" 
    },
    cancellation: {
      cancelledBy: { type: String, default: "" },
      reason: { type: String, default: "" },
      cancelledAt: { type: Date }
    },
    stockDeducted: { type: Boolean, default: false },
    stockRestored: { type: Boolean, default: false },
    notes: { type: String, default: "" },
    manualPayment: {
      amountPaid: { type: Number, default: 0 },
      utr: { type: String, default: "" },
      note: { type: String, default: "" }
    },
    feedbackRating: { type: Number, min: 1, max: 5 },
    shipping: {
      provider: { type: String },
      waybill: { type: String },
      status: { type: String },
      trackingUrl: { type: String }
    },
    shippingAddress: {
      line1: { type: String },
      line2: { type: String },
      city: { type: String },
      state: { type: String },
      pincode: { type: String }
    },
    tracking_id: { type: String, default: "" },
    awb_number: { type: String, default: "" },
    lrn: { type: String, default: "" },
    pickup_id: { type: String, default: "" },
    pickup_date: { type: String, default: "" },
    delhivery_job_id: { type: String, default: "" },
    shipment_status: { type: String, default: "" },
    shipping_charge: { type: Number, default: 0 }
    ,
    shipping_discount: { type: Number, default: 0 },
    orderSource: { type: String, enum: ["RETAILER", "DISTRIBUTOR"], default: "RETAILER", index: true },
    fulfillmentType: { type: String, enum: ["ADMIN", "DISTRIBUTOR"], default: "ADMIN", index: true },
    assignedDistributor: { type: mongoose.Schema.Types.ObjectId, ref: "Distributor", default: null, index: true },
    distributorBuyer: {
      id: { type: mongoose.Schema.Types.ObjectId, ref: "Distributor" },
      name: { type: String, default: "" },
      phone: { type: String, default: "" },
      email: { type: String, default: "" },
      businessName: { type: String, default: "" }
    },
    splitGroupId: { type: String, default: "", index: true },
    distributorStockAdded: { type: Boolean, default: false },
    distributorFinancials: {
      retailerTotal: { type: Number, default: 0 },
      distributorCostTotal: { type: Number, default: 0 },
      distributorMargin: { type: Number, default: 0 }
    },
    userDiscount: {
      type: { type: String, enum: ["PERCENT", "FLAT"], default: "PERCENT" },
      value: { type: Number, default: 0 },
      amount: { type: Number, default: 0 }
    },
    pickupAddress: {
      line1: { type: String },
      line2: { type: String },
      city: { type: String },
      state: { type: String },
      pincode: { type: String },
      country: { type: String, default: "India" }
    },
    sellerGst: { type: String, default: "" },
    pickupLocationName: { type: String, default: "" }
  },
  { timestamps: true }
);

orderSchema.index({ status: 1 });
orderSchema.index({ createdAt: -1 });

export default mongoose.models.Order || mongoose.model("Order", orderSchema);
