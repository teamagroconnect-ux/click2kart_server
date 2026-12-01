import mongoose from "mongoose";
import bcrypt from "bcrypt";

const customerSchema = new mongoose.Schema(
  {
    name: { type: String, required: true, trim: true },
    phone: { type: String, required: true, trim: true, unique: true },
    whatsappNumber: { type: String, default: '', trim: true },
    email: { type: String, unique: true, lowercase: true, trim: true, sparse: true },
    password: { type: String, minlength: 6 },
    address: { type: String, default: "" },
    addresses: [{ 
      fullName: String, 
      phone: String, 
      addressLine1: String, 
      addressLine2: String, 
      city: String, 
      district: String, 
      state: String, 
      pincode: String, 
      isDefault: { type: Boolean, default: false } 
    }],
    purchaseHistory: [{ type: mongoose.Schema.Types.ObjectId, ref: "Bill" }],
    isVerified: { type: Boolean, default: false },
    isActive: { type: Boolean, default: true },
    approvalStatus: { type: String, enum: ['pending', 'approved', 'skipped', 'rejected'], default: 'pending' },
    dob: { type: Date },
    kyc: {
      businessName: { type: String, default: "" },
      tradeName: { type: String, default: "" },
      businessType: { type: String, default: "Retail Store" },
      gstin: { type: String, default: "" },
      pan: { type: String, default: "" },
      panCard: { type: String, default: "" },
      aadhaarNumber: { type: String, default: "" },
      aadhaarCard: { type: String, default: "" },
      aadhaarFront: { type: String, default: "" },
      aadhaarBack: { type: String, default: "" },
      addressLine1: { type: String, default: "" },
      addressLine2: { type: String, default: "" },
      city: { type: String, default: "" },
      district: { type: String, default: "" },
      state: { type: String, default: "" },
      pincode: { type: String, default: "" },
      profilePicture: { type: String, default: "" },
      distributorInviteCode: { type: String, default: "" },
      status: { 
        type: String, 
        enum: ['NOT_SUBMITTED', 'PENDING_VERIFICATION', 'VERIFIED', 'REJECTED'], 
        default: 'NOT_SUBMITTED' 
      },
      submittedAt: { type: Date },
      verifiedAt: { type: Date },
      verifiedBy: { type: String, default: "" },
      rejectionReason: { type: String, default: "" },
      isLocked: { type: Boolean, default: false }
    },
    distributorId: { type: mongoose.Schema.Types.ObjectId, ref: "Distributor", default: null },
    isKycComplete: { type: Boolean, default: false },
    isCreditEnabled: { type: Boolean, default: false },
    creditLimit: { type: Number, default: 0 },
    availableCredit: { type: Number, default: 0 },
    usedCredit: { type: Number, default: 0 },
    outstandingBalance: { type: Number, default: 0 },
    autoPayMandate: {
      mandateId: { type: String, default: "" },
      provider: { type: String, default: "RAZORPAY" },
      status: {
        type: String,
        enum: ["NOT_REGISTERED", "PENDING", "ACTIVE", "FAILED", "REVOKED"],
        default: "NOT_REGISTERED"
      },
      registeredAt: { type: Date },
      lastDebitAttemptAt: { type: Date },
      lastDebitStatus: { type: String, default: "" },
      failureReason: { type: String, default: "" },
      maxAmount: { type: Number, default: 0 }
    },
    tradeCreditAutoPaySchedule: {
      frequency: { type: String, enum: ["DAILY", "WEEKLY"], default: "WEEKLY" },
      weeklyDebitDay: {
        type: String,
        enum: ["MONDAY", "TUESDAY", "WEDNESDAY", "THURSDAY", "FRIDAY", "SATURDAY", "SUNDAY"],
        default: "MONDAY"
      },
      debitTime: { type: String, default: "10:00 AM" },
      updatedAt: { type: Date, default: Date.now },
      updatedBy: { type: String, default: "ADMIN" }
    },
    bankDetails: {
      accountHolder: { type: String, default: "" },
      accountNumber: { type: String, default: "" },
      ifsc: { type: String, default: "" },
      bankName: { type: String, default: "" },
      branch: { type: String, default: "" },
      accountType: { type: String, default: "CURRENT" }
    },
    deliverySettings: {
      delhiveryEnabled: { type: Boolean, default: true },
      localDeliveryEnabled: { type: Boolean, default: false }
    },
    fcmTokens: [
      {
        token: { type: String, required: true, trim: true },
        platform: { type: String, enum: ["android", "ios", "web"], default: "android" },
        updatedAt: { type: Date, default: Date.now }
      }
    ],
    // Per-user push notification opt-ins (synced from the app Settings page).
    // Defaults to true (opt-out model) so important updates reach retailers
    // unless they explicitly turn a category off.
    notificationPrefs: {
      orderUpdates: { type: Boolean, default: true },
      creditAlerts: { type: Boolean, default: true },
      offersPromos: { type: Boolean, default: true }
    },
    // Account deletion is a request → admin-approval workflow. `deletedAt` is
    // only set once an admin approves; until then the account stays usable.
    accountDeletion: {
      deletedAt: { type: Date, default: null },
      reason: { type: String, default: "" },
      requestedVia: { type: String, enum: ["in_app", "web", "admin", ""], default: "" },
      originalEmail: { type: String, default: "" },
      originalPhone: { type: String, default: "" },
      status: { type: String, enum: ["", "PENDING", "APPROVED", "REJECTED"], default: "" },
      requestedAt: { type: Date, default: null },
      reviewedAt: { type: Date, default: null },
      reviewedBy: { type: String, default: "" },
      rejectionReason: { type: String, default: "" }
    }
  },
  { timestamps: true }
);

customerSchema.pre("save", async function (next) {
  if (!this.isModified("password")) return next();
  const salt = await bcrypt.genSalt(10);
  this.password = await bcrypt.hash(this.password, salt);
  next();
});

customerSchema.methods.comparePassword = function (candidate) {
  return bcrypt.compare(candidate, this.password);
};

export default mongoose.models.Customer || mongoose.model("Customer", customerSchema);
