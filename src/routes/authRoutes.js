import express from "express";
import jwt from "jsonwebtoken";
import Admin from "../models/Admin.js";
import Customer from "../models/Customer.js";
import OTP from "../models/OTP.js";
import Distributor from "../models/Distributor.js";
import { sendOTP, sendEmail } from "../lib/mailer.js";
import { sendToCustomer } from "../lib/push.js";
import { rateLimit } from "../middleware/rateLimit.js";

const router = express.Router();

const validateEmailFormat = (email) => {
  return String(email)
    .toLowerCase()
    .match(
      /^(([^<>()[\]\\.,;:\s@"]+(\.[^<>()[\]\\.,;:\s@"]+)*)|(".+"))@((\[[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}\])|(([a-zA-Z\-0-9]+\.)+[a-zA-Z]{2,}))$/
    );
};

// ADMIN LOGIN
router.post("/login", rateLimit("admin-login", 5, 900), async (req, res) => {
  const { email, password } = req.body || {};
  if (!email || !password) return res.status(400).json({ error: "missing_fields" });
  if (!validateEmailFormat(email)) return res.status(400).json({ error: "invalid_email_format" });
  
  const admin = await Admin.findOne({ email: email.toLowerCase().trim(), isActive: true });
  if (!admin) return res.status(401).json({ error: "invalid_credentials" });
  
  const ok = await admin.comparePassword(password);
  if (!ok) return res.status(401).json({ error: "invalid_credentials" });
  
  admin.lastLogin = new Date();
  await admin.save();
  
  const token = jwt.sign(
    { 
      id: admin._id.toString(), 
      role: admin.role || "admin", 
      email: admin.email,
      permissions: admin.permissions || []
    },
    process.env.JWT_SECRET,
    { expiresIn: "12h" }
  );
  res.json({
    token,
    admin: { 
      id: admin._id.toString(), 
      name: admin.name, 
      email: admin.email, 
      role: admin.role || "admin",
      permissions: admin.permissions || []
    }
  });
});

// CUSTOMER SIGNUP - Step 1: Send OTP
router.post("/customer/signup", rateLimit("customer-signup", 3, 600), async (req, res) => {
  const { name, email, phone, password, inviteCode } = req.body || {};
  if (!name || !email || !phone || !password) return res.status(400).json({ error: "missing_fields" });
  if (!validateEmailFormat(email)) return res.status(400).json({ error: "invalid_email_format" });

  const exists = await Customer.findOne({ $or: [{ email: email.toLowerCase() }, { phone }] });
  if (exists) return res.status(400).json({ error: "user_already_exists" });

  // Validate distributor invite code if provided
  let distributor = null;
  if (inviteCode && inviteCode.trim()) {
    distributor = await Distributor.findOne({ inviteCode: inviteCode.trim(), isActive: true, isVerified: true });
    if (!distributor) {
      return res.status(400).json({ error: "invalid_invite_code" });
    }
  }

  const otp = Math.floor(1000 + Math.random() * 9000).toString();
  const expiresAt = new Date(Date.now() + 10 * 60 * 1000); // 10 mins

  await OTP.findOneAndUpdate(
    { email: email.toLowerCase(), purpose: "SIGNUP" },
    { otp, expiresAt, metadata: { name, phone, password, inviteCode } },
    { upsert: true }
  );

  try {
    await sendOTP(email, otp, "ACCOUNT_VERIFICATION");
    res.json({ message: "otp_sent" });
  } catch (err) {
    res.status(500).json({ error: "failed_to_send_email" });
  }
});

// CUSTOMER SIGNUP - Step 2: Verify OTP
router.post("/customer/verify-otp", async (req, res) => {
  const { email, otp } = req.body || {};
  if (!email || !otp) return res.status(400).json({ error: "missing_fields" });

  const record = await OTP.findOne({ email: email.toLowerCase(), otp, purpose: "SIGNUP" });
  if (!record) return res.status(400).json({ error: "invalid_otp" });

  const { name, phone, password, inviteCode } = record.metadata;
  
  // Find distributor by invite code again
  let distributor = null;
  if (inviteCode && inviteCode.trim()) {
    distributor = await Distributor.findOne({ inviteCode: inviteCode.trim(), isActive: true, isVerified: true });
  }
  
  const customer = await Customer.create({
    name,
    email: email.toLowerCase(),
    phone,
    password,
    isVerified: true,
    isActive: true,
    approvalStatus: 'pending',
    kyc: { 
      distributorInviteCode: inviteCode || "",
      status: 'NOT_SUBMITTED',
      isLocked: false
    },
    distributorId: distributor ? distributor._id : null
  });

  await OTP.deleteOne({ _id: record._id });

  try {
    const to = "srinivastechnoservices@gmail.com";
    if (to) {
      await sendEmail({
        to,
        subject: `New retailer application - ${process.env.COMPANY_NAME || "Click2Kart"}`,
        html: `
          <div style="font-family: ui-sans-serif, system-ui; max-width: 560px; margin: auto; padding: 24px; border: 1px solid #eee; border-radius: 12px;">
            <h2 style="color:#111827;margin:0 0 12px;font-weight:800">New Retailer Verified OTP</h2>
            <p style="color:#374151;line-height:1.6">A new user has completed email verification and is proceeding to KYC.</p>
            <h3 style="color:#111827;margin:16px 0 8px;font-weight:700">Retailer Details</h3>
            <ul style="color:#111827;line-height:1.8;padding-left:18px">
              <li><b>Name:</b> ${customer.name}</li>
              <li><b>Email:</b> ${customer.email || "-"}</li>
              <li><b>Phone:</b> ${customer.phone}</li>
              <li><b>Signup Date:</b> ${new Date(customer.createdAt).toLocaleString('en-IN')}</li>
            </ul>
            ${distributor ? `
              <h3 style="color:#111827;margin:16px 0 8px;font-weight:700">Distributor Details</h3>
              <ul style="color:#111827;line-height:1.8;padding-left:18px">
                <li><b>Distributor Name:</b> ${distributor.name || "-"}</li>
                <li><b>Distributor Email:</b> ${distributor.email || "-"}</li>
                <li><b>Distributor Phone:</b> ${distributor.phone || "-"}</li>
                <li><b>Distributor Invite Code:</b> ${distributor.inviteCode}</li>
              </ul>
            ` : ''}
          </div>
        `
      });
    }
  } catch {}

  const token = jwt.sign(
    { id: customer._id.toString(), role: "customer", email: customer.email },
    process.env.JWT_SECRET,
    { expiresIn: "7d" }
  );

  res.json({
    message: "account_created",
    token,
    user: {
      id: customer._id.toString(),
      name: customer.name,
      email: customer.email,
      phone: customer.phone,
      role: "customer",
      isKycComplete: false,
      approvalStatus: 'pending',
      kyc: customer.kyc
    },
    redirectTo: "/verify-kyc"
  });
});

// CUSTOMER LOGIN
router.post("/customer/login", rateLimit("customer-login", 10, 600), async (req, res) => {
  const { email, password } = req.body || {};
  if (!email || !password) return res.status(400).json({ error: "missing_fields" });
  if (!validateEmailFormat(email)) return res.status(400).json({ error: "invalid_email_format" });

  const user = await Customer.findOne({ email: email.toLowerCase().trim() });
  if (!user) return res.status(404).json({ error: "user_not_found" });
  if (user.accountDeletion?.deletedAt) {
    return res.status(403).json({ error: "account_deleted" });
  }
  if (user.isActive === false && user.approvalStatus !== 'pending' && user.approvalStatus !== 'rejected') {
    return res.status(403).json({ error: "account_deactivated" });
  }

  const ok = await user.comparePassword(password);
  if (!ok) return res.status(401).json({ error: "invalid_credentials" });

  const token = jwt.sign(
    { id: user._id.toString(), role: "customer", email: user.email },
    process.env.JWT_SECRET,
    { expiresIn: "7d" }
  );

  // Fire-and-forget login welcome/security notification (no-op until FCM configured)
  sendToCustomer(user, {
    title: "Welcome back to Click2Kart 👋",
    body: `Hi ${user.name || "Retailer"}, you just signed in. Tap to browse fresh wholesale deals.`,
    data: { route: "/" }
  }).catch(() => {});

  res.json({
    token,
    user: { 
      id: user._id.toString(), 
      name: user.name, 
      email: user.email, 
      phone: user.phone,
      role: "customer", 
      isKycComplete: !!user.isKycComplete,
      approvalStatus: user.approvalStatus || 'pending',
      kyc: user.kyc || {},
      isCreditEnabled: !!user.isCreditEnabled,
      creditLimit: user.creditLimit || 0,
      availableCredit: user.availableCredit || 0,
      usedCredit: user.usedCredit || 0,
      outstandingBalance: user.outstandingBalance || 0,
      deliverySettings: user.deliverySettings || { delhiveryEnabled: true, localDeliveryEnabled: false }
    },
    redirectTo: (!user.isKycComplete || user.kyc?.status === 'NOT_SUBMITTED' || user.kyc?.status === 'REJECTED') ? '/verify-kyc' : null
  });
});

// FORGOT PASSWORD - Step 1: Send OTP
router.post("/customer/forgot-password", rateLimit("customer-forgot-password", 3, 600), async (req, res) => {
  const { email } = req.body || {};
  if (!email) return res.status(400).json({ error: "missing_email" });
  if (!validateEmailFormat(email)) return res.status(400).json({ error: "invalid_email_format" });

  const user = await Customer.findOne({ email: email.toLowerCase(), isActive: true });
  if (!user) return res.status(404).json({ error: "user_not_found" });

  const otp = Math.floor(1000 + Math.random() * 9000).toString();
  const expiresAt = new Date(Date.now() + 10 * 60 * 1000);

  await OTP.findOneAndUpdate(
    { email: email.toLowerCase(), purpose: "FORGOT_PASSWORD" },
    { otp, expiresAt },
    { upsert: true }
  );

  try {
    await sendOTP(email, otp, "FORGOT_PASSWORD");
    res.json({ message: "otp_sent" });
  } catch (err) {
    res.status(500).json({ error: "failed_to_send_email" });
  }
});

// FORGOT PASSWORD - Step 2: Reset
router.post("/customer/reset-password", rateLimit("customer-reset-password", 5, 600), async (req, res) => {
  const { email, otp, newPassword } = req.body || {};
  if (!email || !otp || !newPassword) return res.status(400).json({ error: "missing_fields" });

  const record = await OTP.findOne({ email: email.toLowerCase(), otp, purpose: "FORGOT_PASSWORD" });
  if (!record) return res.status(400).json({ error: "invalid_otp" });

  const user = await Customer.findOne({ email: email.toLowerCase() });
  if (!user) return res.status(404).json({ error: "user_not_found" });

  user.password = newPassword;
  await user.save();

  await OTP.deleteOne({ _id: record._id });

  res.json({ message: "password_reset_success" });
});

// CUSTOMER LOGIN VIA OTP - Step 1: Send OTP
router.post("/customer/login-otp/send", rateLimit("customer-otp-login", 3, 600), async (req, res) => {
  const { email } = req.body || {};
  if (!email) return res.status(400).json({ error: "missing_email" });
  if (!validateEmailFormat(email)) return res.status(400).json({ error: "invalid_email_format" });
  const user = await Customer.findOne({ email: String(email).toLowerCase().trim() });
  if (!user) return res.status(404).json({ error: "user_not_found" });
  if (user.accountDeletion?.deletedAt) return res.status(403).json({ error: "account_deleted" });
  if (!user.isActive) return res.status(403).json({ error: "account_pending_approval" });
  const otp = Math.floor(1000 + Math.random() * 9000).toString();
  const expiresAt = new Date(Date.now() + 10 * 60 * 1000);
  await OTP.findOneAndUpdate(
    { email: user.email, purpose: "LOGIN" },
    { otp, expiresAt },
    { upsert: true }
  );
  try {
    await sendOTP(user.email, otp, "LOGIN");
    res.json({ message: "otp_sent" });
  } catch {
    res.status(500).json({ error: "failed_to_send_email" });
  }
});

// CUSTOMER LOGIN VIA OTP - Step 2: Verify
router.post("/customer/login-otp/verify", rateLimit("customer-otp-verify", 5, 600), async (req, res) => {
  const { email, otp } = req.body || {};
  if (!email || !otp) return res.status(400).json({ error: "missing_fields" });
  const record = await OTP.findOne({ email: String(email).toLowerCase().trim(), otp, purpose: "LOGIN" });
  if (!record) return res.status(400).json({ error: "invalid_otp" });
  const user = await Customer.findOne({ email: String(email).toLowerCase().trim() });
  if (!user) return res.status(404).json({ error: "user_not_found" });
  if (!user.isActive && user.approvalStatus !== 'pending' && user.approvalStatus !== 'rejected') {
    return res.status(403).json({ error: "account_deactivated" });
  }
  await OTP.deleteOne({ _id: record._id });
  const token = jwt.sign(
    { id: user._id.toString(), role: "customer", email: user.email },
    process.env.JWT_SECRET,
    { expiresIn: "7d" }
  );
  res.json({
    token,
    user: { 
      id: user._id.toString(), 
      name: user.name, 
      email: user.email, 
      phone: user.phone,
      role: "customer", 
      isKycComplete: !!user.isKycComplete,
      approvalStatus: user.approvalStatus || 'pending',
      kyc: user.kyc || {},
      isCreditEnabled: !!user.isCreditEnabled,
      creditLimit: user.creditLimit || 0,
      availableCredit: user.availableCredit || 0,
      usedCredit: user.usedCredit || 0,
      outstandingBalance: user.outstandingBalance || 0,
      deliverySettings: user.deliverySettings || { delhiveryEnabled: true, localDeliveryEnabled: false }
    },
    redirectTo: (!user.isKycComplete || user.kyc?.status === 'NOT_SUBMITTED' || user.kyc?.status === 'REJECTED') ? '/verify-kyc' : null
  });
});

export default router;
