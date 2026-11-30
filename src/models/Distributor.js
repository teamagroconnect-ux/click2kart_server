import mongoose from "mongoose";
import bcrypt from "bcrypt";

const generateInviteCode = () => {
  return Math.floor(1000 + Math.random() * 9000).toString();
};

const distributorSchema = new mongoose.Schema(
  {
    name: { type: String, required: true, trim: true },
    email: { type: String, default: "", trim: true, unique: true, lowercase: true },
    phone: { type: String, default: "", trim: true },
    whatsappNumber: { type: String, default: "", trim: true },
    password: { type: String, trim: true },
    otp: { type: String },
    otpExpiry: { type: Date },
    isActive: { type: Boolean, default: false },
    isVerified: { type: Boolean, default: false },
    inviteCode: { type: String, trim: true, unique: true, sparse: true },
    businessName: { type: String, trim: true },
    legalBusinessName: { type: String, default: "", trim: true },
    contactName: { type: String, default: "", trim: true },
    businessType: {
      type: String,
      enum: ["INDIVIDUAL", "PROPRIETORSHIP", "PARTNERSHIP", "PRIVATE_LIMITED", "LLP"],
      default: "PROPRIETORSHIP"
    },
    gstNumber: { type: String, trim: true, uppercase: true },
    panNumber: { type: String, trim: true, uppercase: true },
    cinNumber: { type: String, default: "", trim: true, uppercase: true },
    address: { type: String, trim: true },
    city: { type: String, trim: true },
    district: { type: String, trim: true },
    state: { type: String, trim: true },
    pincode: { type: String, trim: true },
    // Warehouse & Delhivery Pickup Location (SmartOdisha-inspired workflow)
    pickupAddress: {
      line1: { type: String, default: "", trim: true },
      line2: { type: String, default: "", trim: true },
      city: { type: String, default: "", trim: true },
      state: { type: String, default: "", trim: true },
      pincode: { type: String, default: "", trim: true }
    },
    pickupName: { type: String, default: "", trim: true },
    pickupPhone: { type: String, default: "", trim: true },
    delhiveryPickupLocation: { type: String, default: "", trim: true },
    pendingPickupAddress: {
      line1: { type: String, default: "", trim: true },
      line2: { type: String, default: "", trim: true },
      city: { type: String, default: "", trim: true },
      state: { type: String, default: "", trim: true },
      pincode: { type: String, default: "", trim: true },
      pickupName: { type: String, default: "", trim: true },
      pickupPhone: { type: String, default: "", trim: true },
      delhiveryPickupLocation: { type: String, default: "", trim: true }
    },
    pickupAddressStatus: {
      type: String,
      enum: ["NOT_SET", "ACTIVE", "PENDING_APPROVAL"],
      default: "NOT_SET"
    },
    pickupAddressRequestedAt: { type: Date },
    bloodGroup: { type: String, trim: true, uppercase: true },
    dob: { type: Date },
    profilePicture: { type: String, trim: true },
    idCard: { type: String, trim: true },
    panCard: { type: String, default: "" },
    aadhaarCard: { type: String, default: "" },
    upiId: { type: String, default: "", trim: true },
    bankAccount: {
      accountHolder: { type: String, trim: true },
      accountNumber: { type: String, trim: true },
      ifscCode: { type: String, trim: true, uppercase: true },
      bankName: { type: String, trim: true },
      branch: { type: String, trim: true },
      accountType: { type: String, enum: ["SAVINGS", "CURRENT"], default: "CURRENT" }
    },
    // Wallet & Payout Ledger
    walletPending: { type: Number, default: 0 },
    walletPaid: { type: Number, default: 0 },
    // Razorpay Route / Easy Split Onboarding
    splitPayoutEnabled: { type: Boolean, default: true },
    razorpayAccountId: { type: String, default: "" },
    razorpayStakeholderId: { type: String, default: "" },
    razorpayProductId: { type: String, default: "" },
    razorpayAccountStatus: {
      type: String,
      enum: ["NOT_CREATED", "PENDING", "ACTIVATED", "NEEDS_CLARIFICATION", "FAILED"],
      default: "NOT_CREATED"
    },
    razorpayLastError: { type: String, default: "" }
  },
  { timestamps: true }
);

distributorSchema.index({ email: 1 }, { sparse: true });

distributorSchema.pre("save", async function (next) {
  if (this.isActive && !this.inviteCode) {
    let code;
    let isUnique = false;
    while (!isUnique) {
      code = generateInviteCode();
      const existing = await mongoose.models.Distributor?.findOne({ inviteCode: code });
      if (!existing) isUnique = true;
    }
    this.inviteCode = code;
  }

  if (!this.isModified("password")) return next();
  if (!this.password) return next();
  const salt = await bcrypt.genSalt(10);
  this.password = await bcrypt.hash(this.password, salt);
  next();
});

distributorSchema.methods.comparePassword = function (candidate) {
  return bcrypt.compare(candidate, this.password);
};

export default mongoose.models.Distributor || mongoose.model("Distributor", distributorSchema);
