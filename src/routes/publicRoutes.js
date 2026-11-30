import express from "express";
import mongoose from "mongoose";
import jwt from "jsonwebtoken";
import Category from "../models/Category.js";
import Brand from "../models/Brand.js";
import Distributor from "../models/Distributor.js";
import DistributorInventory from "../models/DistributorInventory.js";
import Customer from "../models/Customer.js";
import Order from "../models/Order.js";
import OTP from "../models/OTP.js";
import Settings from "../models/Settings.js";
import { sendOTP, sendEmail } from "../lib/mailer.js";
import { getOrSetCache } from "../lib/redis.js";
import { rateLimit } from "../middleware/rateLimit.js";
import { auth } from "../middleware/auth.js";

const router = express.Router();

const validateEmailFormat = (email) => {
  return String(email)
    .toLowerCase()
    .match(
      /^(([^<>()[\]\\.,;:\s@"]+(\.[^<>()[\]\\.,;:\s@"]+)*)|(".+"))@((\[[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}\])|(([a-zA-Z\-0-9]+\.)+[a-zA-Z]{2,}))$/
    );
};

async function computeSummaryForDistributor(distributor) {
  const [inventoryDocs, routedOrders, purchaseOrders] = await Promise.all([
    DistributorInventory.find({ distributor: distributor._id }).lean(),
    Order.find({ assignedDistributor: distributor._id, orderSource: "RETAILER" }).sort({ createdAt: -1 }).lean(),
    Order.find({ "distributorBuyer.id": distributor._id, orderSource: "DISTRIBUTOR" }).sort({ createdAt: -1 }).lean()
  ]);

  const activeRouted = routedOrders.filter((o) => o.status !== "CANCELLED" && o.status !== "RETURNED");
  const totalSales = activeRouted.reduce((sum, o) => sum + Number(o.totalEstimate || 0), 0);
  const totalMargin = activeRouted.reduce((sum, o) => sum + Number(o.distributorFinancials?.distributorMargin || 0), 0);
  const totalInventoryUnits = inventoryDocs.reduce((sum, inv) => sum + Number(inv.stock || 0), 0);
  const totalInventorySkus = inventoryDocs.filter((inv) => Number(inv.stock || 0) > 0).length;

  return {
    distributorName: distributor.name,
    distributorEmail: distributor.email,
    distributorPhone: distributor.phone,
    totalSales,
    totalMargin,
    totalInventoryUnits,
    totalInventorySkus,
    routedOrdersCount: routedOrders.length,
    purchaseOrdersCount: purchaseOrders.length
  };
}

// Public: Validate distributor invite code
router.get("/validate-invite-code", async (req, res) => {
  const { code } = req.query;
  if (!code || !String(code).trim()) {
    return res.status(400).json({ error: "missing_code" });
  }

  const trimmedCode = String(code).trim();
  const distributor = await Distributor.findOne({
    inviteCode: trimmedCode,
    isActive: true,
    isVerified: true
  }).select("name businessName inviteCode isActive isVerified");

  if (!distributor) {
    return res.status(404).json({ error: "invalid_code" });
  }

  res.json({
    valid: true,
    distributorName: distributor.name,
    businessName: distributor.businessName
  });
});

router.get("/categories", async (req, res) => {
  const items = await getOrSetCache("categories:all", async () => {
    return await Category.find({ isActive: true }).sort({ name: 1 }).select({ name: 1, description: 1 });
  }, 86400);
  res.json(items);
});

router.get("/brands", async (req, res) => {
  const active = req.query.active;
  const filter = {};
  if (active === "true") filter.isActive = true;
  if (active === "false") filter.isActive = false;
  const items = await getOrSetCache(`brands:all:${active || "all"}`, async () => {
    return await Brand.find(filter).sort({ name: 1 });
  }, 86400);
  res.json(items);
});

// Public: Get distributor details by ID for verification
router.get("/distributor/:id", async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) {
    return res.status(400).json({ error: "invalid_id" });
  }
  const distributor = await Distributor.findById(req.params.id).select({
    password: 0,
    otp: 0,
    otpExpiry: 0,
    bankAccount: 0
  });
  if (!distributor) {
    return res.status(404).json({ error: "distributor_not_found" });
  }
  res.json(distributor);
});

// Send OTP for Distributor Login (via Email)
router.post("/distributor/send-otp", rateLimit("distributor-send-otp", 3, 600), async (req, res) => {
  const email = String(req.body.email || "").toLowerCase().trim();
  if (!email || !validateEmailFormat(email)) return res.status(400).json({ error: "invalid_email_format" });

  const distributor = await Distributor.findOne({ email, isActive: true });
  if (!distributor) return res.status(404).json({ error: "distributor_not_found" });

  const otp = Math.floor(1000 + Math.random() * 9000).toString();
  distributor.otp = otp;
  distributor.otpExpiry = new Date(Date.now() + 10 * 60 * 1000);
  await distributor.save();

  try {
    await sendOTP(distributor.email, otp, "DISTRIBUTOR_LOGIN");
    res.json({ sent: true, email: distributor.email });
  } catch (err) {
    console.error("Failed to send distributor OTP:", err);
    res.status(500).json({ error: "failed_to_send_otp" });
  }
});

// Distributor Login (via Email + Password/OTP)
router.post("/distributor/login", rateLimit("distributor-login", 10, 600), async (req, res) => {
  const email = String(req.body.email || "").toLowerCase().trim();
  const { password, otp } = req.body || {};

  if (!email) return res.status(400).json({ error: "missing_email" });
  if (!password && !otp) return res.status(400).json({ error: "missing_credentials" });

  const distributor = await Distributor.findOne({ email, isActive: true });
  if (!distributor) return res.status(404).json({ error: "not_found" });

  if (password) {
    if (!distributor.password) {
      return res.status(401).json({ error: "no_password_set" });
    }
    const isValid = await distributor.comparePassword(password);
    if (!isValid) {
      return res.status(401).json({ error: "invalid_password" });
    }
  } else if (otp) {
    if (!distributor.otp || distributor.otp !== otp || new Date() > distributor.otpExpiry) {
      return res.status(401).json({ error: "invalid_otp" });
    }
    distributor.otp = undefined;
    distributor.otpExpiry = undefined;
    await distributor.save();
  }

  const token = jwt.sign(
    { id: distributor._id.toString(), role: "distributor", email: distributor.email },
    process.env.JWT_SECRET,
    { expiresIn: "30d" }
  );

  const summary = await computeSummaryForDistributor(distributor);
  res.json({
    token,
    ...summary
  });
});

// Distributor Signup Step 1 - Send OTP
router.post("/distributor/signup", rateLimit("distributor-signup", 3, 600), async (req, res) => {
  const { name, email, phone, businessName, gstNumber, panNumber, address, city, state, district, pincode, password } = req.body;

  if (!name || !email || !phone || !password) {
    return res.status(400).json({ error: "missing_required_fields" });
  }

  if (!validateEmailFormat(email)) {
    return res.status(400).json({ error: "invalid_email_format" });
  }

  const normalizedEmail = email.toLowerCase().trim();
  const existingDistributor = await Distributor.findOne({ email: normalizedEmail });
  if (existingDistributor) {
    return res.status(400).json({ error: "email_already_registered" });
  }

  const otp = Math.floor(1000 + Math.random() * 9000).toString();
  const expiresAt = new Date(Date.now() + 10 * 60 * 1000);

  await OTP.findOneAndUpdate(
    { email: normalizedEmail, purpose: "DISTRIBUTOR_SIGNUP" },
    {
      otp,
      expiresAt,
      metadata: {
        name,
        email: normalizedEmail,
        phone,
        businessName,
        gstNumber,
        panNumber,
        address,
        city,
        state,
        district,
        pincode,
        password
      }
    },
    { upsert: true }
  );

  try {
    await sendOTP(normalizedEmail, otp, "DISTRIBUTOR_SIGNUP");
    res.json({ message: "otp_sent" });
  } catch (err) {
    console.error("Failed to send distributor signup OTP:", err);
    res.status(500).json({ error: "failed_to_send_otp" });
  }
});

// Distributor Signup Step 2 - Verify OTP & Create Account
router.post("/distributor/verify-otp", async (req, res) => {
  const { email, otp } = req.body;

  if (!email || !otp) {
    return res.status(400).json({ error: "missing_fields" });
  }

  const normalizedEmail = email.toLowerCase().trim();
  const record = await OTP.findOne({
    email: normalizedEmail,
    otp,
    purpose: "DISTRIBUTOR_SIGNUP"
  });

  if (!record) {
    return res.status(400).json({ error: "invalid_otp" });
  }

  const data = record.metadata;

  await Distributor.create({
    name: data.name,
    email: data.email.toLowerCase(),
    phone: data.phone,
    password: data.password,
    businessName: data.businessName,
    gstNumber: data.gstNumber,
    panNumber: data.panNumber,
    address: data.address,
    city: data.city,
    state: data.state,
    district: data.district,
    pincode: data.pincode,
    isVerified: true,
    isActive: false // Needs admin approval
  });

  await OTP.deleteOne({ _id: record._id });

  try {
    const adminEmail = process.env.ADMIN_NOTIFY_EMAIL || process.env.ADMIN_EMAIL || "srinivastechnoservices@gmail.com";
    if (adminEmail) {
      await sendEmail({
        to: adminEmail,
        subject: `New Distributor Application - ${process.env.COMPANY_NAME || "Click2Kart"}`,
        html: `
          <div style="font-family: system-ui; max-width: 600px; margin: auto; padding: 24px; border: 1px solid #eee; border-radius: 12px;">
            <h2 style="color:#111; margin:0 0 12px; font-weight:800;">New Distributor Application</h2>
            <p style="color:#4b5563; line-height:1.6;">A new distributor has applied and verified their email!</p>
            <h3 style="color:#111; margin:16px 0 8px; font-weight:700;">Distributor Details</h3>
            <ul style="color:#111; line-height:1.8; padding-left:18px">
              <li><strong>Name:</strong> ${data.name}</li>
              <li><strong>Email:</strong> ${data.email}</li>
              <li><strong>Phone:</strong> ${data.phone}</li>
              <li><strong>Business:</strong> ${data.businessName || "-"}</li>
              <li><strong>GST:</strong> ${data.gstNumber || "-"}</li>
              <li><strong>PAN:</strong> ${data.panNumber || "-"}</li>
              <li><strong>Address:</strong> ${data.address ? `${data.address}, ${data.city || ""}, ${data.state || ""} - ${data.pincode || ""}` : "-"}</li>
            </ul>
            <p style="color:#6b7280; margin-top:16px; font-size:14px;">Please login to admin panel to review and approve this application.</p>
          </div>
        `
      });
    }
  } catch (err) {
    console.error("Failed to send admin notification for distributor signup:", err);
  }

  res.json({ message: "application_submitted" });
});

router.get("/distributor/me", auth, async (req, res) => {
  if (req.user.role !== "distributor") return res.status(403).json({ error: "forbidden" });
  const distributor = await Distributor.findById(req.user.id).select("-password -otp -otpExpiry").lean();
  if (!distributor) return res.status(404).json({ error: "not_found" });

  const referredBusinesses = await Customer.find({
    $or: [
      { distributorId: distributor._id },
      ...(distributor.inviteCode ? [{ "kyc.distributorInviteCode": distributor.inviteCode }] : [])
    ]
  }).sort({ createdAt: -1 });

  const summary = await computeSummaryForDistributor(distributor);
  res.json({
    ...distributor,
    ...summary,
    referredBusinesses
  });
});

// Update Distributor Profile
router.put("/distributor/profile", auth, async (req, res) => {
  if (req.user.role !== "distributor") return res.status(403).json({ error: "forbidden" });

  const {
    name, phone, businessName, gstNumber, panNumber,
    address, city, state, district, pincode, bankAccount,
    profilePicture, idCard
  } = req.body;

  const updateData = {};
  if (name !== undefined) updateData.name = name;
  if (phone !== undefined) updateData.phone = phone;
  if (businessName !== undefined) updateData.businessName = businessName;
  if (gstNumber !== undefined) updateData.gstNumber = gstNumber;
  if (panNumber !== undefined) updateData.panNumber = panNumber;
  if (address !== undefined) updateData.address = address;
  if (city !== undefined) updateData.city = city;
  if (state !== undefined) updateData.state = state;
  if (district !== undefined) updateData.district = district;
  if (pincode !== undefined) updateData.pincode = pincode;
  if (bankAccount !== undefined) updateData.bankAccount = bankAccount;
  if (profilePicture !== undefined) updateData.profilePicture = profilePicture;
  if (idCard !== undefined) updateData.idCard = idCard;

  const updatedDistributor = await Distributor.findByIdAndUpdate(req.user.id, updateData, { new: true })
    .select("-password -otp -otpExpiry")
    .lean();

  const summary = await computeSummaryForDistributor(updatedDistributor);
  res.json({
    ...updatedDistributor,
    ...summary
  });
});

// Change Distributor Password
router.put("/distributor/change-password", auth, async (req, res) => {
  if (req.user.role !== "distributor") return res.status(403).json({ error: "forbidden" });

  const { currentPassword, newPassword } = req.body;
  if (!newPassword) {
    return res.status(400).json({ error: "missing_fields" });
  }

  const distributor = await Distributor.findById(req.user.id);
  if (!distributor) return res.status(404).json({ error: "not_found" });

  if (distributor.password && currentPassword) {
    const isValid = await distributor.comparePassword(currentPassword);
    if (!isValid) {
      return res.status(401).json({ error: "invalid_current_password" });
    }
  }

  distributor.password = newPassword;
  await distributor.save();
  res.json({ message: "password_updated" });
});

// FORGOT PASSWORD - Step 1: Send OTP
router.post("/distributor/forgot-password", rateLimit("distributor-forgot-password", 3, 600), async (req, res) => {
  const { email } = req.body || {};
  if (!email) return res.status(400).json({ error: "missing_email" });
  if (!validateEmailFormat(email)) return res.status(400).json({ error: "invalid_email_format" });

  const distributor = await Distributor.findOne({ email: email.toLowerCase(), isActive: true });
  if (!distributor) return res.status(404).json({ error: "distributor_not_found" });

  const otp = Math.floor(1000 + Math.random() * 9000).toString();
  const expiresAt = new Date(Date.now() + 10 * 60 * 1000);

  await OTP.findOneAndUpdate(
    { email: email.toLowerCase(), purpose: "DISTRIBUTOR_FORGOT_PASSWORD" },
    { otp, expiresAt },
    { upsert: true }
  );

  try {
    await sendOTP(email, otp, "DISTRIBUTOR_FORGOT_PASSWORD");
    res.json({ message: "otp_sent" });
  } catch {
    res.status(500).json({ error: "failed_to_send_email" });
  }
});

// FORGOT PASSWORD - Step 2: Reset
router.post("/distributor/reset-password", rateLimit("distributor-reset-password", 5, 600), async (req, res) => {
  const { email, otp, newPassword } = req.body || {};
  if (!email || !otp || !newPassword) return res.status(400).json({ error: "missing_fields" });

  const record = await OTP.findOne({ email: email.toLowerCase(), otp, purpose: "DISTRIBUTOR_FORGOT_PASSWORD" });
  if (!record) return res.status(400).json({ error: "invalid_otp" });

  const distributor = await Distributor.findOne({ email: email.toLowerCase() });
  if (!distributor) return res.status(404).json({ error: "distributor_not_found" });

  distributor.password = newPassword;
  await distributor.save();
  await OTP.deleteOne({ _id: record._id });

  res.json({ message: "password_reset_success" });
});

router.get("/bank-details", async (req, res) => {
  try {
    const settings = await Settings.getDefaultSettings();
    const bank = settings.bankDetails || {};
    const isConfigured = Boolean(
      bank.enabled &&
      (bank.accountNumber || bank.upiId)
    );
    res.json({
      enabled: isConfigured,
      bankDetails: isConfigured ? {
        bankName: bank.bankName || "",
        accountHolder: bank.accountHolder || "",
        accountNumber: bank.accountNumber || "",
        ifscCode: bank.ifscCode || "",
        branch: bank.branch || "",
        upiId: bank.upiId || "",
        qrCodeUrl: bank.qrCodeUrl || ""
      } : null
    });
  } catch (err) {
    console.error("GET /api/public/bank-details error:", err);
    res.status(500).json({ error: "failed_to_fetch_bank_details" });
  }
});

// Public Web Account Deletion Request (Required by Google Play Store Data Safety Policy)
router.post("/account-deletion-request", rateLimit("account-deletion-request", 5, 600), async (req, res) => {
  try {
    const { email, phone, reason = "" } = req.body || {};
    const cleanEmail = String(email || "").trim().toLowerCase();
    const cleanPhone = String(phone || "").replace(/\D/g, "");

    if (!cleanEmail && cleanPhone.length < 10) {
      return res.status(400).json({ error: "email_or_phone_required" });
    }
    if (cleanEmail && !validateEmailFormat(cleanEmail)) {
      return res.status(400).json({ error: "invalid_email_format" });
    }

    const requestId = `DEL-${Date.now().toString().slice(-8)}`;
    const matchedCustomer = await Customer.findOne({
      $or: [
        ...(cleanEmail ? [{ email: cleanEmail }] : []),
        ...(cleanPhone.length >= 10 ? [{ phone: cleanPhone.slice(-10) }, { phone: cleanPhone }] : [])
      ]
    }).select("name email phone outstandingBalance");

    try {
      const adminEmail = process.env.SUPPORT_EMAIL || "srinivastechnoservices@gmail.com";
      await sendEmail({
        to: adminEmail,
        subject: `[${requestId}] Play Store Web Account Deletion Request`,
        html: `
          <div style="font-family: ui-sans-serif, system-ui; max-width: 560px; margin: auto; padding: 20px; border: 1px solid #e5e7eb; border-radius: 12px;">
            <h2 style="margin:0 0 10px;color:#111827">Account Deletion Request (${requestId})</h2>
            <p style="color:#374151">A customer submitted an external account deletion request via the Play Store web deletion form.</p>
            <ul style="color:#111827;line-height:1.7">
              <li><b>Submitted Email:</b> ${cleanEmail || "-"}</li>
              <li><b>Submitted Phone:</b> ${cleanPhone || "-"}</li>
              <li><b>Matched Retailer:</b> ${matchedCustomer ? `${matchedCustomer.name} (${matchedCustomer._id})` : "Not directly matched"}</li>
              <li><b>Outstanding Balance:</b> ₹${Number(matchedCustomer?.outstandingBalance || 0).toLocaleString("en-IN")}</li>
              <li><b>Reason:</b> ${String(reason || "Not specified").slice(0, 500)}</li>
            </ul>
          </div>
        `
      });
    } catch (mailErr) {
      console.error("Account deletion notification email failed:", mailErr?.message || mailErr);
    }

    return res.json({
      ok: true,
      requestId,
      message: "Your account deletion request has been logged and will be processed within 7 business days after verifying any pending Trade Credit settlements."
    });
  } catch (err) {
    console.error("POST /api/public/account-deletion-request error:", err);
    return res.status(500).json({ error: "deletion_request_failed" });
  }
});

export default router;
