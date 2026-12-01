import express from "express";
import mongoose from "mongoose";
import { auth, requireRole } from "../middleware/auth.js";
import Customer from "../models/Customer.js";
import Review from "../models/Review.js";
import { notifyAdmin } from "../lib/socket.js";

const router = express.Router();

router.get("/me", auth, async (req, res) => {
  if (req.user.role === "admin") {
    const Admin = (await import("../models/Admin.js")).default;
    const admin = await Admin.findById(req.user.id).select("name email");
    if (!admin) return res.status(404).json({ error: "not_found" });
    return res.json({
      id: admin._id.toString(),
      name: admin.name,
      email: admin.email,
      role: "admin"
    });
  }

  const user = await Customer.findById(req.user.id).select(
    "name email phone whatsappNumber address isKycComplete kyc dob isCreditEnabled creditLimit availableCredit usedCredit outstandingBalance deliverySettings bankDetails autoPayMandate tradeCreditAutoPaySchedule isActive accountDeletion notificationPrefs"
  );
  if (!user) return res.status(404).json({ error: "not_found" });
  if (user.accountDeletion?.deletedAt) {
    return res.status(403).json({ error: "account_deleted" });
  }
  res.json({
    id: user._id.toString(),
    name: user.name,
    email: user.email || "",
    phone: user.phone,
    whatsappNumber: user.whatsappNumber || "",
    defaultAddress: user.address || "",
    isKycComplete: !!user.isKycComplete,
    kyc: user.kyc || {},
    dob: user.dob,
    role: "customer",
    isCreditEnabled: !!user.isCreditEnabled,
    creditLimit: user.creditLimit || 0,
    availableCredit: user.availableCredit || 0,
    usedCredit: user.usedCredit || 0,
    outstandingBalance: user.outstandingBalance || 0,
    deliverySettings: user.deliverySettings || { delhiveryEnabled: true, localDeliveryEnabled: false },
    bankDetails: user.bankDetails || {},
    autoPayMandate: user.autoPayMandate || { status: "NOT_REGISTERED" },
    tradeCreditAutoPaySchedule: user.tradeCreditAutoPaySchedule || {},
    notificationPrefs: user.notificationPrefs || { orderUpdates: true, creditAlerts: true, offersPromos: true },
    deletionStatus: user.accountDeletion?.status || "",
    deletionRequestedAt: user.accountDeletion?.requestedAt || null,
    deletionRejectionReason: user.accountDeletion?.rejectionReason || ""
  });
});

// Save the retailer's per-category push notification opt-ins so the server
// can filter broadcasts accordingly.
router.put("/notification-prefs", auth, requireRole("customer"), async (req, res) => {
  try {
    const { orderUpdates, creditAlerts, offersPromos } = req.body || {};
    const customer = await Customer.findById(req.user.id);
    if (!customer) return res.status(404).json({ error: "not_found" });

    const prefs = { ...(customer.notificationPrefs || {}) };
    if (typeof orderUpdates === "boolean") prefs.orderUpdates = orderUpdates;
    if (typeof creditAlerts === "boolean") prefs.creditAlerts = creditAlerts;
    if (typeof offersPromos === "boolean") prefs.offersPromos = offersPromos;
    customer.notificationPrefs = prefs;
    await customer.save();

    return res.json({ ok: true, notificationPrefs: customer.notificationPrefs });
  } catch (err) {
    console.error("PUT /api/user/notification-prefs error:", err);
    return res.status(500).json({ error: "failed_to_save_notification_prefs" });
  }
});

router.get("/kyc", auth, requireRole("customer"), async (req, res) => {
  try {
    const user = await Customer.findById(req.user.id).select(
      "name email phone approvalStatus isKycComplete kyc"
    );
    if (!user) return res.status(404).json({ error: "not_found" });

    return res.json({
      name: user.name,
      email: user.email,
      phone: user.phone,
      approvalStatus: user.approvalStatus,
      isKycComplete: !!user.isKycComplete,
      kyc: user.kyc || {}
    });
  } catch (err) {
    console.error("Failed to get KYC status:", err);
    return res.status(500).json({ error: "server_error" });
  }
});

// Customer KYC Full Submission Endpoint (Structured Single-Process Flow)
router.post("/kyc/submit", auth, requireRole("customer"), async (req, res) => {
  try {
    const user = await Customer.findById(req.user.id);
    if (!user) return res.status(404).json({ error: "not_found" });

    // Strict Lock Check: If already locked or under review/verified, do not accept re-submissions
    if (user.kyc?.isLocked || ['PENDING_VERIFICATION', 'VERIFIED'].includes(user.kyc?.status)) {
      return res.status(400).json({ 
        error: "kyc_locked", 
        message: "Your KYC documents are already submitted and locked for security. If you need any corrections, please raise a support ticket."
      });
    }

    const {
      businessName,
      tradeName,
      businessType,
      gstin,
      pan,
      panCard,
      aadhaarNumber,
      aadhaarFront,
      aadhaarBack,
      addressLine1,
      addressLine2,
      city,
      district,
      state,
      pincode
    } = req.body || {};

    if (!businessName || !businessName.trim()) {
      return res.status(400).json({ error: "missing_business_name", message: "Business / Shop Name is required." });
    }

    const cleanPan = String(pan || "").trim().toUpperCase();
    if (!cleanPan || !/^[A-Z]{5}[0-9]{4}[A-Z]{1}$/.test(cleanPan)) {
      return res.status(400).json({ error: "invalid_pan", message: "A valid 10-character PAN number is required (e.g. ABCDE1234F)." });
    }

    if (!panCard || !panCard.trim()) {
      return res.status(400).json({ error: "missing_pan_card", message: "PAN card document photo is required." });
    }

    const cleanAadhaar = String(aadhaarNumber || "").replace(/\D/g, "");
    if (!cleanAadhaar || cleanAadhaar.length !== 12) {
      return res.status(400).json({ error: "invalid_aadhaar", message: "A valid 12-digit Aadhaar number is required." });
    }

    if (!aadhaarFront || !aadhaarFront.trim()) {
      return res.status(400).json({ error: "missing_aadhaar_front", message: "Aadhaar Card Front photo is required." });
    }

    if (!addressLine1 || !addressLine1.trim() || !city || !city.trim() || !state || !state.trim() || !pincode || !pincode.trim()) {
      return res.status(400).json({ error: "missing_address", message: "Complete business address (Line 1, City, State, Pincode) is required." });
    }

    // Optional GSTIN format check if provided
    const cleanGst = String(gstin || "").trim().toUpperCase();
    if (cleanGst && !/^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z]{1}[1-9A-Z]{1}Z[0-9A-Z]{1}$/.test(cleanGst)) {
      return res.status(400).json({ error: "invalid_gstin", message: "Invalid GSTIN format. Please enter a valid 15-character GSTIN or leave blank." });
    }

    // Assemble updated KYC object
    user.kyc = {
      ...(user.kyc || {}),
      businessName: businessName.trim(),
      tradeName: (tradeName || businessName).trim(),
      businessType: businessType || "Retail Store",
      gstin: cleanGst,
      pan: cleanPan,
      panCard: panCard.trim(),
      aadhaarNumber: cleanAadhaar,
      aadhaarCard: aadhaarFront.trim(),
      aadhaarFront: aadhaarFront.trim(),
      aadhaarBack: (aadhaarBack || "").trim(),
      addressLine1: addressLine1.trim(),
      addressLine2: (addressLine2 || "").trim(),
      city: city.trim(),
      district: (district || city).trim(),
      state: state.trim(),
      pincode: pincode.trim(),
      status: "PENDING_VERIFICATION",
      submittedAt: new Date(),
      isLocked: true,
      rejectionReason: ""
    };

    user.approvalStatus = "pending";

    // Set submitted address as default business address
    const defaultBusinessAddr = {
      fullName: user.name,
      phone: user.phone,
      addressLine1: addressLine1.trim(),
      addressLine2: (addressLine2 || "").trim(),
      city: city.trim(),
      district: (district || city).trim(),
      state: state.trim(),
      pincode: pincode.trim(),
      isDefault: true
    };

    user.address = `${addressLine1.trim()}${addressLine2 ? ', ' + addressLine2.trim() : ''}, ${city.trim()}, ${state.trim()} - ${pincode.trim()}`;

    if (!user.addresses) user.addresses = [];
    user.addresses.forEach(a => { a.isDefault = false; });
    user.addresses.unshift(defaultBusinessAddr);

    await user.save();

    // Notify Admin via socket
    try {
      const { notifyAdmin } = await import("../lib/socket.js");
      notifyAdmin("kyc_submission", {
        userId: user._id,
        name: user.name,
        phone: user.phone,
        businessName: user.kyc.businessName
      });
    } catch {}

    return res.json({
      success: true,
      message: "KYC application submitted successfully and is now under verification.",
      kyc: user.kyc
    });
  } catch (err) {
    console.error("KYC submission failed:", err);
    return res.status(500).json({ error: "server_error", message: "Failed to submit KYC. Please try again." });
  }
});

router.put("/kyc", auth, requireRole("customer"), async (req, res) => {
  const payload = req.body || {};
  const user = await Customer.findById(req.user.id);
  if (!user) return res.status(404).json({ error: "not_found" });

  if (user.kyc?.isLocked || ['PENDING_VERIFICATION', 'VERIFIED'].includes(user.kyc?.status)) {
    return res.status(400).json({ 
      error: "kyc_locked", 
      message: "KYC documents are locked. Please raise a support ticket to request updates." 
    });
  }

  const allowed = ["businessName", "gstin", "pan", "panCard", "aadhaarNumber", "aadhaarCard", "aadhaarFront", "aadhaarBack", "addressLine1", "addressLine2", "city", "district", "state", "pincode", "profilePicture"];
  const restricted = ["businessName", "gstin", "pan", "aadhaarNumber"];
  
  const kyc = { ...(user.kyc || {}) };
  
  for (const k of allowed) {
    if (typeof payload[k] === "string") {
      const value = payload[k].trim();
      if (!restricted.includes(k) || !kyc[k]) {
        kyc[k] = value;
      }
    }
  }

  const requiredFilled = (kyc.businessName && kyc.pan && kyc.panCard && kyc.aadhaarNumber && kyc.aadhaarFront && kyc.addressLine1 && kyc.city && kyc.state && kyc.pincode);
  
  user.kyc = kyc;
  user.isKycComplete = !!requiredFilled;
  await user.save();

  res.json({ isKycComplete: user.isKycComplete, kyc: user.kyc });
});

router.put("/profile", auth, requireRole("customer"), async (req, res) => {
  const { address, name, dob, whatsappNumber } = req.body;
  const user = await Customer.findById(req.user.id);
  if (!user) return res.status(404).json({ error: "not_found" });

  if (address !== undefined) user.address = address;
  if (typeof name === "string") user.name = name.trim();
  // Phone and email are strictly locked for customer accounts; updates require admin support ticket
  if (dob) user.dob = new Date(dob);
  if (typeof whatsappNumber === "string") user.whatsappNumber = whatsappNumber.trim();

  await user.save();
  res.json({ success: true });
});

router.put("/change-password", auth, requireRole("customer"), async (req, res) => {
  const { currentPassword, newPassword, confirmPassword } = req.body;
  if (!newPassword || !confirmPassword) {
    return res.status(400).json({ error: "all_fields_required" });
  }
  if (newPassword !== confirmPassword) {
    return res.status(400).json({ error: "passwords_do_not_match" });
  }
  if (newPassword.length < 6) {
    return res.status(400).json({ error: "password_too_short" });
  }

  const user = await Customer.findById(req.user.id);
  if (!user) return res.status(404).json({ error: "not_found" });

  // Only check current password if one exists and is provided
  if (user.password && currentPassword) {
    const isMatch = await user.comparePassword(currentPassword);
    if (!isMatch) {
      return res.status(401).json({ error: "incorrect_password" });
    }
  }

  user.password = newPassword;
  await user.save();

  res.json({ success: true });
});

// Addresses endpoints
router.get("/addresses", auth, requireRole("customer"), async (req, res) => {
  const user = await Customer.findById(req.user.id);
  if (!user) return res.status(404).json({ error: "not_found" });
  
  // If no addresses, check if kyc address exists and add it as default
  if (!user.addresses || user.addresses.length === 0) {
    if (user.kyc && user.kyc.addressLine1) {
      const defaultAddress = {
        _id: new mongoose.Types.ObjectId(),
        fullName: user.name,
        phone: user.phone,
        addressLine1: user.kyc.addressLine1,
        addressLine2: user.kyc.addressLine2,
        city: user.kyc.city,
        district: user.kyc.district,
        state: user.kyc.state,
        pincode: user.kyc.pincode,
        isDefault: true
      };
      user.addresses = [defaultAddress];
      await user.save();
    }
  }
  
  res.json(user.addresses || []);
});

router.post("/addresses", auth, requireRole("customer"), async (req, res) => {
  const user = await Customer.findById(req.user.id);
  if (!user) return res.status(404).json({ error: "not_found" });
  
  const newAddress = {
    _id: new mongoose.Types.ObjectId(),
    fullName: req.body.fullName || user.name,
    phone: req.body.phone || user.phone,
    addressLine1: req.body.addressLine1,
    addressLine2: req.body.addressLine2,
    city: req.body.city,
    district: req.body.district,
    state: req.body.state,
    pincode: req.body.pincode,
    isDefault: req.body.isDefault || user.addresses.length === 0
  };
  
  // If new address is default, unset others
  if (newAddress.isDefault) {
    user.addresses.forEach(a => { a.isDefault = false; });
  }
  
  user.addresses.push(newAddress);
  await user.save();
  
  // Also update kyc address if this is the first address or it's set as default
  if (user.addresses.length === 1 || newAddress.isDefault) {
    user.kyc.addressLine1 = newAddress.addressLine1;
    user.kyc.addressLine2 = newAddress.addressLine2;
    user.kyc.city = newAddress.city;
    user.kyc.district = newAddress.district;
    user.kyc.state = newAddress.state;
    user.kyc.pincode = newAddress.pincode;
    await user.save();
  }
  
  res.status(201).json(newAddress);
});

router.put("/addresses/:id", auth, requireRole("customer"), async (req, res) => {
  const user = await Customer.findById(req.user.id);
  if (!user) return res.status(404).json({ error: "not_found" });
  
  const addrIndex = user.addresses.findIndex(a => a._id.toString() === req.params.id);
  if (addrIndex === -1) return res.status(404).json({ error: "address_not_found" });
  
  // Update fields
  const updated = { ...user.addresses[addrIndex].toObject() };
  if (req.body.fullName) updated.fullName = req.body.fullName;
  if (req.body.phone) updated.phone = req.body.phone;
  if (req.body.addressLine1) updated.addressLine1 = req.body.addressLine1;
  if (req.body.addressLine2 !== undefined) updated.addressLine2 = req.body.addressLine2;
  if (req.body.city) updated.city = req.body.city;
  if (req.body.district) updated.district = req.body.district;
  if (req.body.state) updated.state = req.body.state;
  if (req.body.pincode) updated.pincode = req.body.pincode;
  
  // Handle default
  if (req.body.isDefault) {
    user.addresses.forEach(a => { a.isDefault = false; });
    updated.isDefault = true;
  }
  
  user.addresses[addrIndex] = updated;
  await user.save();
  
  // Also update kyc address if this is the default
  if (updated.isDefault) {
    user.kyc.addressLine1 = updated.addressLine1;
    user.kyc.addressLine2 = updated.addressLine2;
    user.kyc.city = updated.city;
    user.kyc.district = updated.district;
    user.kyc.state = updated.state;
    user.kyc.pincode = updated.pincode;
    await user.save();
  }
  
  res.json(updated);
});

router.put("/addresses/:id/default", auth, requireRole("customer"), async (req, res) => {
  const user = await Customer.findById(req.user.id);
  if (!user) return res.status(404).json({ error: "not_found" });
  
  const addr = user.addresses.find(a => a._id.toString() === req.params.id);
  if (!addr) return res.status(404).json({ error: "address_not_found" });
  
  // Set all to false, then this one to true
  user.addresses.forEach(a => { a.isDefault = false; });
  addr.isDefault = true;
  await user.save();
  
  // Update kyc address
  user.kyc.addressLine1 = addr.addressLine1;
  user.kyc.addressLine2 = addr.addressLine2;
  user.kyc.city = addr.city;
  user.kyc.district = addr.district;
  user.kyc.state = addr.state;
  user.kyc.pincode = addr.pincode;
  await user.save();
  
  res.json(user.addresses);
});

router.delete("/addresses/:id", auth, requireRole("customer"), async (req, res) => {
  const user = await Customer.findById(req.user.id);
  if (!user) return res.status(404).json({ error: "not_found" });
  
  const initialLength = user.addresses.length;
  user.addresses = user.addresses.filter(a => a._id.toString() !== req.params.id);
  
  // If we deleted the default, set the first one as default
  if (initialLength > 1 && user.addresses.length > 0) {
    user.addresses[0].isDefault = true;
  }
  
  await user.save();
  res.json({ success: true });
});

// Get list of product IDs user has reviewed
router.get("/reviews/products", auth, requireRole("customer"), async (req, res) => {
  const reviews = await Review.find({ customer: req.user.id }).select("product").lean();
  const productIds = reviews.map(r => r.product.toString());
  res.json({ productIds });
});

// Register or update device FCM push notification token
router.post("/fcm-token", auth, requireRole("customer"), async (req, res) => {
  try {
    const { token, platform = "android" } = req.body || {};
    const cleanToken = String(token || "").trim();
    if (!cleanToken) return res.status(400).json({ error: "fcm_token_required" });

    const normalizedPlatform = ["android", "ios", "web"].includes(String(platform).toLowerCase())
      ? String(platform).toLowerCase()
      : "android";

    const customer = await Customer.findById(req.user.id);
    if (!customer) return res.status(404).json({ error: "not_found" });

    const existing = Array.isArray(customer.fcmTokens) ? customer.fcmTokens : [];
    const filtered = existing.filter((entry) => entry?.token !== cleanToken);
    filtered.push({ token: cleanToken, platform: normalizedPlatform, updatedAt: new Date() });
    customer.fcmTokens = filtered.slice(-5);
    await customer.save();

    return res.json({ ok: true, count: customer.fcmTokens.length });
  } catch (err) {
    console.error("POST /api/user/fcm-token error:", err);
    return res.status(500).json({ error: "failed_to_register_fcm_token" });
  }
});

// In-app account deletion REQUEST. Deletion is NOT performed here — it is
// queued for admin approval. The account stays active until an admin approves.
router.delete("/me", auth, requireRole("customer"), async (req, res) => {
  try {
    const { reason = "" } = req.body || {};
    const customer = await Customer.findById(req.user.id);
    if (!customer) return res.status(404).json({ error: "not_found" });

    if (customer.accountDeletion?.deletedAt) {
      return res.status(400).json({ error: "already_deleted" });
    }
    if (customer.accountDeletion?.status === "PENDING") {
      return res.status(400).json({
        error: "request_already_pending",
        message: "Your account deletion request is already pending admin approval."
      });
    }

    const unpaidBalance = Math.max(Number(customer.outstandingBalance || 0), Number(customer.usedCredit || 0));
    if (unpaidBalance > 0) {
      return res.status(409).json({
        error: "outstanding_credit_balance",
        message: `Please clear your pending Trade Credit dues (₹${unpaidBalance.toLocaleString("en-IN")}) before requesting account deletion.`
      });
    }

    if (!customer.accountDeletion) customer.accountDeletion = {};
    customer.accountDeletion.status = "PENDING";
    customer.accountDeletion.requestedAt = new Date();
    customer.accountDeletion.reason = String(reason || "User requested account deletion from mobile app").slice(0, 500);
    customer.accountDeletion.requestedVia = "in_app";
    customer.accountDeletion.originalEmail = customer.email || "";
    customer.accountDeletion.originalPhone = customer.phone || "";
    customer.accountDeletion.reviewedAt = null;
    customer.accountDeletion.reviewedBy = "";
    customer.accountDeletion.rejectionReason = "";
    await customer.save();

    // Alert admins in real-time so they can review the request.
    notifyAdmin("account_deletion_request", {
      customerId: String(customer._id),
      name: customer.name,
      phone: customer.phone,
      reason: customer.accountDeletion.reason,
      requestedAt: customer.accountDeletion.requestedAt
    });

    return res.json({
      ok: true,
      pendingApproval: true,
      message: "Your account deletion request has been submitted. Our team will review and process it shortly."
    });
  } catch (err) {
    console.error("DELETE /api/user/me error:", err);
    return res.status(500).json({ error: "account_deletion_request_failed" });
  }
});

export default router;
