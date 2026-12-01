import express from "express";
import mongoose from "mongoose";
import { auth, requireRole, requirePermission } from "../middleware/auth.js";
import Product from "../models/Product.js";
import Customer from "../models/Customer.js";
import OfflineCustomer from "../models/OfflineCustomer.js";
import Bill from "../models/Bill.js";
import Distributor from "../models/Distributor.js";
import { sendEmail } from "../lib/mailer.js";
import { sendToCustomer } from "../lib/push.js";

import Admin from "../models/Admin.js";
import Settings from "../models/Settings.js";
import AdminExcel from "../models/AdminExcel.js";

const router = express.Router();

// Verify deletion password
router.post("/verify-deletion-password", auth, requireRole("admin"), async (req, res) => {
  try {
    const { password } = req.body;
    if (!password) return res.status(400).json({ error: "Password required" });

    const admin = await Admin.findById(req.user.id);
    if (!admin) return res.status(404).json({ error: "Admin not found" });

    const isMatch = await admin.compareDeletionPassword(password);
    if (!isMatch) return res.status(401).json({ error: "Invalid password" });

    res.json({ valid: true });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: "Server error" });
  }
});

// Get all staff members
router.get("/staff", auth, requireRole("admin"), async (req, res) => {
  const staff = await Admin.find({ role: "staff" }).select("-password");
  res.json(staff);
});

// Create new staff
router.post("/staff", auth, requireRole("admin"), async (req, res) => {
  const { name, email, password, permissions } = req.body || {};
  if (!name || !email || !password) return res.status(400).json({ error: "missing_fields" });
  
  const exists = await Admin.findOne({ email: email.toLowerCase() });
  if (exists) return res.status(400).json({ error: "email_exists" });

  const staff = await Admin.create({
    name,
    email: email.toLowerCase(),
    password,
    role: "staff",
    permissions: permissions || [],
    isActive: true
  });

  const staffObj = staff.toObject();
  delete staffObj.password;
  res.status(201).json(staffObj);
});

// Update staff permissions/status
router.put("/staff/:id", auth, requireRole("admin"), async (req, res) => {
  const { name, permissions, isActive, password } = req.body || {};
  const staff = await Admin.findById(req.params.id);
  if (!staff) return res.status(404).json({ error: "not_found" });

  if (name) staff.name = name;
  if (permissions) staff.permissions = permissions;
  if (isActive !== undefined) staff.isActive = isActive;
  if (password) staff.password = password;

  await staff.save();
  const staffObj = staff.toObject();
  delete staffObj.password;
  res.json(staffObj);
});

// Delete staff
router.delete("/staff/:id", auth, requireRole("admin"), async (req, res) => {
  // Verify deletion password
  const { password } = req.body;
  if (!password) {
    return res.status(400).json({ error: "Deletion password required" });
  }
  const admin = await Admin.findById(req.user.id);
  if (!admin) return res.status(404).json({ error: "Admin not found" });
  const isValid = await admin.compareDeletionPassword(password);
  if (!isValid) {
    return res.status(401).json({ error: "Invalid deletion password" });
  }
  
  await Admin.findByIdAndDelete(req.params.id);
  res.json({ deleted: true });
});

router.get("/stats", auth, async (req, res) => {
  const Order = (await import("../models/Order.js")).default;
  const SupportTicket = (await import("../models/SupportTicket.js")).default;
  const settings = await Settings.getDefaultSettings();
  const threshold = settings.lowStockThreshold || 5;
  
  // Aggregate inventory stats directly in DB for efficiency
  const invStats = await Product.aggregate([
    { $match: { isActive: true } },
    {
      $project: {
        skus: {
          $cond: {
            if: { $and: [{ $isArray: "$variants" }, { $gt: [{ $size: "$variants" }, 0] }] },
            then: {
              $filter: {
                input: "$variants",
                as: "v",
                cond: { $ne: ["$$v.isActive", false] }
              }
            },
            else: [{ stock: "$stock", isActive: true }]
          }
        }
      }
    },
    { $unwind: "$skus" },
    {
      $group: {
        _id: null,
        totalSkus: { $sum: 1 },
        totalUnits: { $sum: "$skus.stock" },
        outOfStock: { $sum: { $cond: [{ $eq: ["$skus.stock", 0] }, 1, 0] } },
        lowStockCount: { $sum: { $cond: [{ $and: [{ $gt: ["$skus.stock", 0] }, { $lte: ["$skus.stock", threshold] }] }, 1, 0] } }
      }
    }
  ]);

  const [actualProductsCount, totalCustomers, pendingCustomers, skippedCustomers, totalBills, lowStockProducts, newOrders, pendingCash, pendingSupportTickets, inProgressSupportTickets, resolvedSupportTickets] = await Promise.all([
    Product.countDocuments({ isActive: true }),
    Customer.countDocuments({ isActive: true }),
    Customer.countDocuments({ approvalStatus: 'pending' }),
    Customer.countDocuments({ approvalStatus: 'skipped' }),
    Bill.countDocuments({}),
    Product.find({ 
      isActive: true, 
      $or: [
        { variants: { $exists: true, $not: { $size: 0 } }, "variants.stock": { $lte: threshold } },
        { variants: { $exists: false }, stock: { $lte: threshold } },
        { variants: { $size: 0 }, stock: { $lte: threshold } }
      ]
    })
      .sort({ stock: 1 })
      .limit(20),
    Order.countDocuments({ status: "NEW" }),
    Order.countDocuments({ status: "PENDING_ADMIN_APPROVAL" }),
    SupportTicket.countDocuments({ status: 'Open' }),
    SupportTicket.countDocuments({ status: 'In Progress' }),
    SupportTicket.countDocuments({ status: 'Resolved' })
  ]);

  const inv = invStats[0] || { totalSkus: 0, totalUnits: 0, outOfStock: 0, lowStockCount: 0 };

  // Flatten low stock to SKU level
  const lowStock = [];
  lowStockProducts.forEach(p => {
    if (p.variants && p.variants.length > 0) {
      p.variants.forEach(v => {
        if (v.isActive !== false && v.stock <= threshold) {
          lowStock.push({
            _id: `${p._id}_${v.sku}`,
            productId: p._id,
            name: `${p.name} (${v.sku || 'No SKU'})`,
            stock: v.stock,
            isVariant: true,
            sku: v.sku
          });
        }
      });
    } else if (p.stock <= threshold) {
      lowStock.push({
        _id: p._id,
        productId: p._id,
        name: p.name,
        stock: p.stock,
        isVariant: false
      });
    }
  });

  res.json({ 
    actualProductsCount,
    totalProducts: inv.totalSkus, 
    totalUnits: inv.totalUnits,
    outOfStock: inv.outOfStock,
    lowStockCount: inv.lowStockCount,
    totalCustomers, 
    pendingCustomers,
    skippedCustomers,
    totalBills, 
    lowStock: lowStock.sort((a, b) => a.stock - b.stock).slice(0, 10), 
    newOrders, 
    pendingCash,
    pendingSupportTickets,
    inProgressSupportTickets,
    resolvedSupportTickets
  });
});

// Get settings from database
router.get("/settings", auth, requireRole("admin"), async (req, res) => {
  try {
    const settings = await Settings.getDefaultSettings();
    res.json(settings);
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: "Failed to load settings" });
  }
});

// Update settings
router.put("/settings", auth, requireRole("admin"), async (req, res) => {
  try {
    const settings = await Settings.getDefaultSettings();
    
    // Update all provided fields
    Object.keys(req.body).forEach(key => {
      if (key in settings.schema.paths || key === "bankDetails") {
        if (key === "bankDetails" && typeof req.body.bankDetails === "object") {
          settings.bankDetails = {
            ...(settings.bankDetails?.toObject?.() || settings.bankDetails || {}),
            ...req.body.bankDetails
          };
        } else if (key === "distributorPlatformFeePercent") {
          const val = Number(req.body[key]);
          settings.distributorPlatformFeePercent = Number.isFinite(val) ? Math.min(100, Math.max(0, val)) : 0;
        } else if (key === "splitSettlementMode") {
          settings.splitSettlementMode = req.body[key] === "INSTANT" ? "INSTANT" : "ON_DELIVERY";
        } else if (key === "easySplitEnabled") {
          settings.easySplitEnabled = Boolean(req.body[key]);
        } else {
          settings[key] = req.body[key];
        }
      }
    });
    
    await settings.save();
    res.json(settings);
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: "Failed to update settings" });
  }
});

// Update admin deletion password (requires old password)
router.put("/deletion-password", auth, requireRole("admin"), async (req, res) => {
  try {
    const { oldPassword, newPassword } = req.body;
    if (!oldPassword || !newPassword || newPassword.length < 6) {
      return res.status(400).json({ error: "Old password and new password (min 6 chars) required" });
    }

    const admin = await Admin.findById(req.user.id);
    if (!admin) return res.status(404).json({ error: "Admin not found" });

    // Verify old password
    const isMatch = await admin.compareDeletionPassword(oldPassword);
    if (!isMatch) {
      return res.status(401).json({ error: "Invalid old password" });
    }

    admin.deletionPassword = newPassword;
    await admin.save();

    res.json({ success: true });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: "Server error" });
  }
});

// Change admin login password (requires old password)
router.put("/change-password", auth, requireRole("admin"), async (req, res) => {
  try {
    const { oldPassword, newPassword } = req.body;
    if (!oldPassword || !newPassword || newPassword.length < 6) {
      return res.status(400).json({ error: "Old password and new password (min 6 chars) required" });
    }

    const admin = await Admin.findById(req.user.id);
    if (!admin) return res.status(404).json({ error: "Admin not found" });

    // Verify old password
    const isMatch = await admin.comparePassword(oldPassword);
    if (!isMatch) {
      return res.status(401).json({ error: "Invalid old password" });
    }

    admin.password = newPassword;
    await admin.save();

    res.json({ success: true });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: "Server error" });
  }
});

router.get("/customers", auth, requirePermission("customers"), async (req, res) => {
  const { q, status } = req.query;
  const filter = {};
  if (q) {
    filter.$or = [
      { name: { $regex: String(q), $options: "i" } },
      { phone: { $regex: String(q), $options: "i" } }
    ];
  }
  if (status) {
    if (status === 'pending') filter.approvalStatus = 'pending';
    else if (status === 'skipped') filter.approvalStatus = 'skipped';
    else if (status === 'approved') filter.approvalStatus = 'approved';
  }
  
  const customers = await Customer.find(filter).sort({ createdAt: -1 });
  
  // Enrich with order counts and distributor details
  const Order = (await import("../models/Order.js")).default;
  const enriched = await Promise.all(customers.map(async (c) => {
    const orderCount = await Order.countDocuments({ "customer.phone": c.phone });
    let distributor = null;
    if (c.distributorId) {
      distributor = await Distributor.findById(c.distributorId).select("-password -otp -otpExpiry");
    } else if (c.kyc?.distributorInviteCode) {
      distributor = await Distributor.findOne({ inviteCode: c.kyc.distributorInviteCode }).select("-password -otp -otpExpiry");
    }
    return { ...c.toObject(), orderCount, distributor: distributor ? distributor.toObject() : null };
  }));

  res.json(enriched);
});

router.get("/customers/:id", auth, requirePermission("customers"), async (req, res) => {
  const id = req.params.id;
  let user = null;
  if (mongoose.isValidObjectId(id)) {
    user = await Customer.findById(id).select("-password");
  }
  if (!user) {
    user = await Customer.findOne({ phone: id }).select("-password");
  }
  if (!user) return res.status(404).json({ error: "not_found" });
  const Order = (await import("../models/Order.js")).default;
  const Bill = (await import("../models/Bill.js")).default;
  const orders = await Order.find({ "customer.phone": user.phone }).sort({ createdAt: -1 }).limit(10);
  const bills = await Bill.find({ customer: user._id }).sort({ createdAt: -1 }).limit(10);
  
  let distributor = null;
  if (user.distributorId) {
    distributor = await Distributor.findById(user.distributorId).select("-password -otp -otpExpiry");
  } else if (user.kyc?.distributorInviteCode) {
    distributor = await Distributor.findOne({ inviteCode: user.kyc.distributorInviteCode }).select("-password -otp -otpExpiry");
  }
  
  res.json({ user, orders, bills, distributor: distributor ? distributor.toObject() : null });
});

router.get("/distributors/invite/:code", auth, requireRole("admin"), async (req, res) => {
  const code = String(req.params.code || "").trim();
  if (!/^\d{4}$/.test(code)) {
    return res.status(400).json({ error: "invalid_invite_code" });
  }

  const distributor = await Distributor.findOne({ inviteCode: code });
  if (!distributor) return res.status(404).json({ error: "distributor_not_found" });

  res.json({
    _id: distributor._id,
    name: distributor.name,
    email: distributor.email,
    phone: distributor.phone,
    businessName: distributor.businessName,
    gstNumber: distributor.gstNumber,
    panNumber: distributor.panNumber,
    address: distributor.address,
    city: distributor.city,
    district: distributor.district,
    state: distributor.state,
    pincode: distributor.pincode,
    inviteCode: distributor.inviteCode
  });
});

router.put("/customers/:id", auth, requirePermission("customers"), async (req, res) => {
  const id = req.params.id;
  const user = await Customer.findById(id);
  if (!user) return res.status(404).json({ error: "not_found" });

  const {
    name,
    email,
    phone,
    isActive,
    approvalStatus,
    kyc,
    distributorInviteCode,
    distributorUpdate,
    deliverySettings
  } = req.body || {};

  if (name !== undefined) user.name = String(name).trim();
  if (email !== undefined) user.email = String(email).trim().toLowerCase();
  if (phone !== undefined) user.phone = String(phone).trim();
  if (isActive !== undefined) user.isActive = Boolean(isActive);
  if (approvalStatus !== undefined) user.approvalStatus = String(approvalStatus).trim();

  if (deliverySettings && typeof deliverySettings === 'object') {
    user.deliverySettings = user.deliverySettings || {};
    if (deliverySettings.delhiveryEnabled !== undefined) {
      user.deliverySettings.delhiveryEnabled = Boolean(deliverySettings.delhiveryEnabled);
    }
    if (deliverySettings.localDeliveryEnabled !== undefined) {
      user.deliverySettings.localDeliveryEnabled = Boolean(deliverySettings.localDeliveryEnabled);
    }
  }

  if (kyc && typeof kyc === 'object') {
    const kycFields = [
      'businessName', 'gstin', 'pan', 'pincode', 'state', 'city', 'addressLine1', 'addressLine2', 'profilePicture'
    ];
    kycFields.forEach((field) => {
      if (kyc[field] !== undefined) {
        user.kyc[field] = String(kyc[field]).trim();
      }
    });
  }

  if (distributorInviteCode !== undefined) {
    const code = String(distributorInviteCode).trim();
    if (code && !/^\d{4}$/.test(code)) {
      return res.status(400).json({ error: "invalid_distributor_invite_code" });
    }
    user.kyc = user.kyc || {};
    user.kyc.distributorInviteCode = code;
    if (code) {
      const foundDist = await Distributor.findOne({ inviteCode: code });
      if (!foundDist) {
        return res.status(404).json({ error: "distributor_not_found" });
      }
      user.distributorId = foundDist._id;
    } else {
      user.distributorId = null;
    }
  }

  await user.save();

  let distributor = null;
  if (user.distributorId || user.kyc?.distributorInviteCode) {
    distributor = user.distributorId
      ? await Distributor.findById(user.distributorId)
      : await Distributor.findOne({ inviteCode: user.kyc.distributorInviteCode });
    if (distributor && distributorUpdate && typeof distributorUpdate === 'object') {
      const distFields = [
        'name', 'email', 'phone', 'businessName', 'gstNumber', 'panNumber', 'address', 'city', 'district', 'state', 'pincode', 'inviteCode'
      ];
      distFields.forEach((field) => {
        if (distributorUpdate[field] !== undefined) {
          distributor[field] = String(distributorUpdate[field]).trim();
        }
      });
      await distributor.save();
    }
  }

  res.json({ user, distributor: distributor ? distributor.toObject() : null });
});

router.delete("/customers/:id", auth, requireRole("admin"), async (req, res) => {
  const id = req.params.id;
  
  // Verify deletion password
  const { password } = req.body;
  if (!password) {
    return res.status(400).json({ error: "Deletion password required" });
  }
  const admin = await Admin.findById(req.user.id);
  if (!admin) return res.status(404).json({ error: "Admin not found" });
  const isValid = await admin.compareDeletionPassword(password);
  if (!isValid) {
    return res.status(401).json({ error: "Invalid deletion password" });
  }
  
  const removed = await Customer.findByIdAndDelete(id);
  if (!removed) return res.status(404).json({ error: "not_found" });
  res.json({ deleted: true });
});

router.get("/kyc/requests", auth, requirePermission("customers"), async (req, res) => {
  try {
    const { status, q } = req.query;

    const pendingCriteria = {
      $or: [
        { 'kyc.status': 'PENDING_VERIFICATION' },
        {
          isKycComplete: { $ne: true },
          'kyc.status': { $nin: ['VERIFIED', 'REJECTED'] },
          $or: [
            { 'kyc.pan': { $exists: true, $nin: ['', null] } },
            { 'kyc.panCard': { $exists: true, $nin: ['', null] } },
            { 'kyc.aadhaarFront': { $exists: true, $nin: ['', null] } },
            { 'kyc.aadhaarCard': { $exists: true, $nin: ['', null] } },
            { 'kyc.aadhaarNumber': { $exists: true, $nin: ['', null] } },
            { 'kyc.businessName': { $exists: true, $nin: ['', null] } },
            { 'kyc.gstin': { $exists: true, $nin: ['', null] } }
          ]
        }
      ]
    };

    const verifiedCriteria = {
      $or: [
        { 'kyc.status': 'VERIFIED' },
        { isKycComplete: true }
      ]
    };

    const rejectedCriteria = {
      'kyc.status': 'REJECTED'
    };

    const andConditions = [];

    if (status && status !== 'all') {
      if (status === 'PENDING') {
        andConditions.push(pendingCriteria);
      } else if (status === 'VERIFIED') {
        andConditions.push(verifiedCriteria);
      } else if (status === 'REJECTED') {
        andConditions.push(rejectedCriteria);
      } else {
        andConditions.push({ 'kyc.status': status });
      }
    }

    if (q) {
      andConditions.push({
        $or: [
          { name: { $regex: String(q), $options: "i" } },
          { phone: { $regex: String(q), $options: "i" } },
          { email: { $regex: String(q), $options: "i" } },
          { "kyc.businessName": { $regex: String(q), $options: "i" } },
          { "kyc.pan": { $regex: String(q), $options: "i" } },
          { "kyc.aadhaarNumber": { $regex: String(q), $options: "i" } },
          { "kyc.gstin": { $regex: String(q), $options: "i" } }
        ]
      });
    }

    const filter = andConditions.length > 0 ? { $and: andConditions } : {};

    const customers = await Customer.find(filter)
      .select("-password")
      .sort({ 'kyc.submittedAt': -1, createdAt: -1 })
      .lean();

    const Order = (await import("../models/Order.js")).default;

    const enriched = await Promise.all(customers.map(async (c) => {
      const orderCount = await Order.countDocuments({ "customer.phone": c.phone });
      let distributor = null;
      if (c.distributorId) {
        distributor = await Distributor.findById(c.distributorId).select('name email phone inviteCode businessName').lean();
      } else if (c.kyc?.distributorInviteCode) {
        distributor = await Distributor.findOne({ inviteCode: c.kyc.distributorInviteCode }).select('name email phone inviteCode businessName').lean();
      }
      return {
        ...c,
        orderCount,
        distributor
      };
    }));

    const [pendingCount, verifiedCount, rejectedCount, totalCount] = await Promise.all([
      Customer.countDocuments(pendingCriteria),
      Customer.countDocuments(verifiedCriteria),
      Customer.countDocuments(rejectedCriteria),
      Customer.countDocuments({})
    ]);

    res.json({
      items: enriched,
      counts: {
        pending: pendingCount,
        verified: verifiedCount,
        rejected: rejectedCount,
        total: totalCount
      }
    });
  } catch (err) {
    console.error("Failed to load KYC requests:", err);
    res.status(500).json({ error: "server_error" });
  }
});

// APPROVE SIGNUP REQUEST (Activates account, but does NOT approve KYC)
router.post("/customers/:id/approve", auth, requirePermission("customers"), async (req, res) => {
  const id = req.params.id;
  const updated = await Customer.findByIdAndUpdate(
    id, 
    { 
      isActive: true, 
      approvalStatus: 'approved'
    }, 
    { new: true }
  );
  if (!updated) return res.status(404).json({ error: "not_found" });

  if (updated.email) {
    try {
      const base =
        (process.env.CLIENT_URL && process.env.CLIENT_URL.replace(/\/$/, "")) ||
        (req.headers.origin && String(req.headers.origin).replace(/\/$/, "")) ||
        "https://click2kart.net";
      await sendEmail({
        to: updated.email,
        subject: `Retailer Account Approved - ${process.env.COMPANY_NAME || "Click2Kart"}`,
        html: `
          <div style="font-family: ui-sans-serif, system-ui; max-width: 560px; margin: auto; padding: 24px; border: 1px solid #eee; border-radius: 12px;">
            <h2 style="color:#059669;margin:0 0 12px;font-weight:800">Welcome, ${updated.name}!</h2>
            <p style="color:#374151;line-height:1.6">Your retailer account signup request has been approved by Click2Kart administration.</p>
            <p style="color:#374151;line-height:1.6">Please sign in and complete your structured KYC verification to unlock ordering and wholesale billing.</p>
            <a href="${base}/verify-kyc" style="display:inline-block;margin-top:12px;padding:12px 20px;background:#7c3aed;color:#fff;text-decoration:none;border-radius:10px;font-weight:700">Complete KYC Verification</a>
            <p style="color:#6b7280;margin-top:24px;font-size:12px">&copy; ${new Date().getFullYear()} ${process.env.COMPANY_NAME || "Click2Kart"}</p>
          </div>
        `
      });
    } catch {}
  }
  sendToCustomer(updated, {
    title: "Account approved 🎉",
    body: `Welcome ${updated.name || "Retailer"}! Complete your KYC to unlock wholesale ordering.`,
    data: { route: "/verify-kyc" }
  }).catch(() => {});
  res.json({ approved: true, customer: updated });
});

// DEDICATED KYC APPROVAL
router.post("/customers/:id/approve-kyc", auth, requirePermission("customers"), async (req, res) => {
  const id = req.params.id;
  const updated = await Customer.findByIdAndUpdate(
    id, 
    { 
      isActive: true, 
      approvalStatus: 'approved',
      isVerified: true,
      isKycComplete: true,
      'kyc.status': 'VERIFIED',
      'kyc.verifiedAt': new Date(),
      'kyc.verifiedBy': req.user?.email || req.user?.name || 'Admin',
      'kyc.isLocked': true,
      'kyc.rejectionReason': ''
    }, 
    { new: true }
  );
  if (!updated) return res.status(404).json({ error: "not_found" });

  if (updated.email) {
    try {
      const base =
        (process.env.CLIENT_URL && process.env.CLIENT_URL.replace(/\/$/, "")) ||
        (req.headers.origin && String(req.headers.origin).replace(/\/$/, "")) ||
        "https://click2kart.net";
      await sendEmail({
        to: updated.email,
        subject: `KYC & Retailer Verified - ${process.env.COMPANY_NAME || "Click2Kart"}`,
        html: `
          <div style="font-family: ui-sans-serif, system-ui; max-width: 560px; margin: auto; padding: 24px; border: 1px solid #eee; border-radius: 12px;">
            <h2 style="color:#059669;margin:0 0 12px;font-weight:800">Congratulations, ${updated.name}!</h2>
            <p style="color:#374151;line-height:1.6">Your KYC documents have been reviewed and approved by Click2Kart Compliance. Your retailer account is now verified and active with full order access.</p>
            <div style="background:#f8fafc;padding:16px;border-radius:8px;margin:16px 0;font-size:13px;color:#334155">
              <div><b>Business Name:</b> ${updated.kyc?.businessName || updated.name}</div>
              ${updated.kyc?.gstin ? `<div><b>GSTIN:</b> ${updated.kyc.gstin}</div>` : ''}
              <div><b>Status:</b> <span style="color:#059669;font-weight:700">VERIFIED ✓</span></div>
            </div>
            <a href="${base}/products" style="display:inline-block;margin-top:12px;padding:12px 20px;background:#7c3aed;color:#fff;text-decoration:none;border-radius:10px;font-weight:700">Explore Product Catalogue</a>
            <p style="color:#6b7280;margin-top:24px;font-size:12px">&copy; ${new Date().getFullYear()} ${process.env.COMPANY_NAME || "Click2Kart"}</p>
          </div>
        `
      });
    } catch {}
  }
  sendToCustomer(updated, {
    title: "KYC verified ✅",
    body: `Congratulations ${updated.name || "Retailer"}! Your business KYC is approved. Wholesale rates unlocked.`,
    data: { route: "/products" }
  }).catch(() => {});
  res.json({ approved: true, customer: updated });
});

router.post("/customers/:id/reject-kyc", auth, requirePermission("customers"), async (req, res) => {
  const id = req.params.id;
  const { reason } = req.body || {};
  const rejectionReason = reason && reason.trim() ? reason.trim() : "Documents could not be verified. Please check and re-upload clear photos.";

  const updated = await Customer.findByIdAndUpdate(
    id,
    {
      approvalStatus: 'rejected',
      'kyc.status': 'REJECTED',
      'kyc.rejectionReason': rejectionReason,
      'kyc.isLocked': false
    },
    { new: true }
  );
  if (!updated) return res.status(404).json({ error: "not_found" });

  if (updated.email) {
    try {
      const base =
        (process.env.CLIENT_URL && process.env.CLIENT_URL.replace(/\/$/, "")) ||
        (req.headers.origin && String(req.headers.origin).replace(/\/$/, "")) ||
        "https://click2kart.net";
      await sendEmail({
        to: updated.email,
        subject: `KYC Document Revision Required - ${process.env.COMPANY_NAME || "Click2Kart"}`,
        html: `
          <div style="font-family: ui-sans-serif, system-ui; max-width: 560px; margin: auto; padding: 24px; border: 1px solid #fee2e2; border-radius: 12px;">
            <h2 style="color:#dc2626;margin:0 0 12px;font-weight:800">KYC Verification Update</h2>
            <p style="color:#374151;line-height:1.6">Dear ${updated.name}, your KYC documents could not be verified for the following reason:</p>
            <div style="background:#fff1f2;border:1px solid #fecdd3;padding:14px;border-radius:8px;margin:16px 0;font-size:13px;color:#991b1b;font-weight:600">
              Reason: ${rejectionReason}
            </div>
            <p style="color:#374151;line-height:1.6">Please log in to your account and re-upload the requested documents to complete your verification.</p>
            <a href="${base}/verify-kyc" style="display:inline-block;margin-top:12px;padding:12px 20px;background:#dc2626;color:#fff;text-decoration:none;border-radius:10px;font-weight:700">Re-submit Documents</a>
          </div>
        `
      });
    } catch {}
  }

  sendToCustomer(updated, {
    title: "KYC needs correction ⚠️",
    body: `Please re-upload your documents: ${rejectionReason}`,
    data: { route: "/verify-kyc" }
  }).catch(() => {});
  res.json({ rejected: true, customer: updated });
});

router.post("/customers/:id/skip", auth, requirePermission("customers"), async (req, res) => {
  const id = req.params.id;
  const updated = await Customer.findByIdAndUpdate(id, { approvalStatus: 'skipped' }, { new: true });
  if (!updated) return res.status(404).json({ error: "not_found" });
  res.json({ skipped: true, customer: updated });
});

// -------- Account Deletion Requests (admin approval workflow) --------

// Anonymize PII / soft-delete the customer. `deletedAt` marks the account as
// truly deleted; logging in afterwards is blocked by the auth middleware.
const performAccountDeletion = (customer, { via = "admin", reason = "", reviewedBy = "" } = {}) => {
  const suffix = `${customer._id.toString()}_${Date.now()}`;
  const originalEmail = customer.accountDeletion?.originalEmail || customer.email || "";
  const originalPhone = customer.accountDeletion?.originalPhone || customer.phone || "";

  customer.accountDeletion.deletedAt = new Date();
  customer.accountDeletion.status = "APPROVED";
  customer.accountDeletion.reviewedAt = new Date();
  customer.accountDeletion.reviewedBy = reviewedBy;
  customer.accountDeletion.reason = reason || customer.accountDeletion.reason || "";
  customer.accountDeletion.requestedVia = customer.accountDeletion.requestedVia || via;
  customer.accountDeletion.originalEmail = originalEmail;
  customer.accountDeletion.originalPhone = originalPhone;

  customer.isActive = false;
  customer.fcmTokens = [];
  customer.addresses = [];
  customer.address = "";
  customer.whatsappNumber = "";
  customer.bankDetails = {};
  customer.email = `deleted_${suffix}@deleted.click2kart.in`;
  customer.phone = `del_${suffix}`;
};

// List all pending account deletion requests.
router.get("/deletion-requests", auth, requirePermission("customers"), async (req, res) => {
  try {
    const items = await Customer.find({ "accountDeletion.status": "PENDING" })
      .select("name email phone kyc.businessName accountDeletion isKycComplete createdAt")
      .sort({ "accountDeletion.requestedAt": -1 })
      .lean();
    res.json(items);
  } catch (err) {
    console.error("GET /admin/deletion-requests error:", err);
    res.status(500).json({ error: "server_error" });
  }
});

// Approve a deletion request → performs the actual soft-delete/anonymize.
router.post("/deletion-requests/:id/approve", auth, requirePermission("customers"), async (req, res) => {
  try {
    const customer = await Customer.findById(req.params.id);
    if (!customer) return res.status(404).json({ error: "not_found" });
    if (customer.accountDeletion?.deletedAt) return res.status(400).json({ error: "already_deleted" });
    if (!customer.accountDeletion) customer.accountDeletion = {};

    // Capture the token + notify the retailer BEFORE PII is wiped.
    await sendToCustomer(customer, {
      title: "Account deletion approved",
      body: "Your Click2Kart retailer account has been closed as requested. Thank you for your business."
    }).catch(() => {});

    performAccountDeletion(customer, {
      via: customer.accountDeletion.requestedVia || "admin",
      reason: customer.accountDeletion.reason || "",
      reviewedBy: req.user?.email || req.user?.name || "Admin"
    });
    await customer.save();

    res.json({ approved: true });
  } catch (err) {
    console.error("POST /admin/deletion-requests/:id/approve error:", err);
    res.status(500).json({ error: "server_error" });
  }
});

// Reject a deletion request → keep the account active and notify the retailer.
router.post("/deletion-requests/:id/reject", auth, requirePermission("customers"), async (req, res) => {
  try {
    const { reason } = req.body || {};
    const rejectionReason =
      reason && reason.trim()
        ? reason.trim()
        : "Your account deletion request was reviewed and declined. Please contact support for details.";

    const customer = await Customer.findByIdAndUpdate(
      req.params.id,
      {
        "accountDeletion.status": "REJECTED",
        "accountDeletion.reviewedAt": new Date(),
        "accountDeletion.reviewedBy": req.user?.email || req.user?.name || "Admin",
        "accountDeletion.rejectionReason": rejectionReason
      },
      { new: true }
    );
    if (!customer) return res.status(404).json({ error: "not_found" });

    await sendToCustomer(customer, {
      title: "Deletion request declined",
      body: rejectionReason
    }).catch(() => {});

    res.json({ rejected: true });
  } catch (err) {
    console.error("POST /admin/deletion-requests/:id/reject error:", err);
    res.status(500).json({ error: "server_error" });
  }
});

// Top buyers analytics
router.get("/analytics/top-buyers", auth, requireRole("admin"), async (req, res) => {
  const Order = (await import("../models/Order.js")).default;
  const limit = Math.min(50, Math.max(1, parseInt(req.query.limit) || 10));
  const agg = await Order.aggregate([
    {
      $group: {
        _id: "$customer.phone",
        name: { $last: "$customer.name" },
        email: { $last: "$customer.email" },
        totalSpent: { $sum: "$totalEstimate" },
        orderCount: { $sum: 1 }
      }
    },
    { $sort: { totalSpent: -1 } },
    { $limit: limit }
  ]);
  res.json(agg.map(x => ({
    phone: x._id,
    name: x.name || "",
    email: x.email || "",
    totalSpent: x.totalSpent || 0,
    orderCount: x.orderCount || 0
  })));
});

// Revenue and Top Products Summary
router.get("/revenue/summary", auth, requireRole("admin"), async (req, res) => {
  const Order = (await import("../models/Order.js")).default;
  try {
    const totalAgg = await Order.aggregate([
      { $match: { status: { $nin: ["CANCELLED", "PENDING_PAYMENT"] } } },
      { $group: { _id: null, total: { $sum: "$totalEstimate" }, count: { $sum: 1 } } }
    ]);

    const now = new Date();
    const startOfMonth = new Date(now.getFullYear(), now.getMonth(), 1);
    const monthAgg = await Order.aggregate([
      { $match: { status: { $nin: ["CANCELLED", "PENDING_PAYMENT"] }, createdAt: { $gte: startOfMonth } } },
      { $group: { _id: null, total: { $sum: "$totalEstimate" } } }
    ]);

    const pendingCount = await Order.countDocuments({ status: "NEW" });

    // Top Products Aggregation (PRODUCT-BASED - User requested)
    const topProductsAgg = await Order.aggregate([
      { $match: { status: { $nin: ["CANCELLED", "PENDING_PAYMENT"] } } },
      { $unwind: "$items" },
      {
        $group: {
          _id: "$items.product",
          name: { $first: "$items.name" },
          revenue: { $sum: "$items.lineTotal" },
          quantity: { $sum: "$items.quantity" }
        }
      },
      { $sort: { revenue: -1 } },
      { $limit: 5 }
    ]);

    const topBuyersAgg = await Order.aggregate([
      { $match: { status: { $nin: ["CANCELLED", "PENDING_PAYMENT"] } } },
      {
        $group: {
          _id: "$customer.phone",
          name: { $first: "$customer.name" },
          phone: { $first: "$customer.phone" },
          total: { $sum: "$totalEstimate" }
        }
      },
      { $sort: { total: -1 } },
      { $limit: 5 }
    ]);

    res.json({
      totalRevenue: totalAgg[0]?.total || 0,
      totalOrders: totalAgg[0]?.count || 0,
      thisMonthRevenue: monthAgg[0]?.total || 0,
      pendingOrders: pendingCount,
      topProducts: topProductsAgg.map(p => ({
        id: p._id,
        name: p.name,
        revenue: p.revenue,
        quantity: p.quantity
      })),
      topBuyers: topBuyersAgg
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Offline Customers CRUD
router.get("/offline-customers", auth, requirePermission("offline-customers"), async (req, res) => {
  const { q } = req.query;
  const filter = {};
  if (q) {
    filter.$or = [
      { name: { $regex: String(q), $options: "i" } },
      { phone: { $regex: String(q), $options: "i" } },
      { email: { $regex: String(q), $options: "i" } }
    ];
  }
  const items = await OfflineCustomer.find(filter).sort({ createdAt: -1 });
  res.json(items);
});

router.get("/offline-customers/:id", auth, requirePermission("offline-customers"), async (req, res) => {
  const customer = await OfflineCustomer.findById(req.params.id);
  if (!customer) return res.status(404).json({ error: "not_found" });
  const bills = await Bill.find({ offlineCustomer: req.params.id }).sort({ createdAt: -1 }).limit(10);
  res.json({ customer, bills });
});

router.post("/offline-customers", auth, requirePermission("offline-customers"), async (req, res) => {
  const { name, email, phone, whatsappNumber, address, notes } = req.body;
  if (!name || !phone) return res.status(400).json({ error: "name and phone required" });
  const customer = await OfflineCustomer.create({ name, email, phone, whatsappNumber, address, notes });
  res.status(201).json(customer);
});

router.put("/offline-customers/:id", auth, requirePermission("offline-customers"), async (req, res) => {
  const customer = await OfflineCustomer.findByIdAndUpdate(req.params.id, req.body, { new: true });
  if (!customer) return res.status(404).json({ error: "not_found" });
  res.json(customer);
});

router.delete("/offline-customers/:id", auth, requireRole("admin"), async (req, res) => {
  // Verify deletion password
  const { password } = req.body;
  if (!password) {
    return res.status(400).json({ error: "Deletion password required" });
  }
  const admin = await Admin.findById(req.user.id);
  if (!admin) return res.status(404).json({ error: "Admin not found" });
  const isValid = await admin.compareDeletionPassword(password);
  if (!isValid) {
    return res.status(401).json({ error: "Invalid deletion password" });
  }
  
  await OfflineCustomer.findByIdAndDelete(req.params.id);
  res.json({ deleted: true });
});

// SKU Breakdown for a specific Product
router.get("/revenue/product/:id/skus", auth, requireRole("admin"), async (req, res) => {
  const Order = (await import("../models/Order.js")).default;
  if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ error: "invalid_id" });
  
  try {
    const skuAgg = await Order.aggregate([
      { $match: { status: { $nin: ["CANCELLED", "PENDING_PAYMENT"] } } },
      { $unwind: "$items" },
      { $match: { "items.product": new mongoose.Types.ObjectId(req.params.id) } },
      {
        $group: {
          _id: "$items.variantSku",
          name: { $first: "$items.name" },
          revenue: { $sum: "$items.lineTotal" },
          quantity: { $sum: "$items.quantity" }
        }
      },
      { $sort: { revenue: -1 } },
      { $limit: 5 }
    ]);

    res.json({
      productId: req.params.id,
      skus: skuAgg.map(s => ({
        sku: s._id || "No SKU",
        revenue: s.revenue,
        quantity: s.quantity
      }))
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Get Excel list
router.get("/excel/list", auth, requireRole("admin"), async (req, res) => {
  try {
    const list = await AdminExcel.find({}).select("fileName updatedAt").sort({ updatedAt: -1 });
    res.json(list);
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: "Failed to load excel list" });
  }
});

// Create new Excel sheet
router.post("/excel", auth, requireRole("admin"), async (req, res) => {
  try {
    const { fileName, data } = req.body || {};
    const name = String(fileName || "New Spreadsheet").trim();
    const sheet = await AdminExcel.create({
      fileName: name,
      data: data || [["Item", "Quantity", "Price", "Total"], ["", "", "", ""]]
    });
    res.status(201).json(sheet);
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: "Failed to create excel sheet" });
  }
});

// Get specific Excel data or default
router.get("/excel/:id?", auth, requireRole("admin"), async (req, res) => {
  try {
    const { id } = req.params;
    let excel;
    if (id && mongoose.isValidObjectId(id)) {
      excel = await AdminExcel.findById(id);
    } else {
      excel = await AdminExcel.findOne().sort({ updatedAt: -1 });
      if (!excel) {
        excel = await AdminExcel.create({
          fileName: "admin-data",
          data: [["Item", "Quantity", "Price", "Total"], ["", "", "", ""]]
        });
      }
    }
    if (!excel) return res.status(404).json({ error: "Excel sheet not found" });
    res.json(excel);
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: "Failed to load excel data" });
  }
});

// Update specific Excel data
router.put("/excel/:id", auth, requireRole("admin"), async (req, res) => {
  try {
    const { id } = req.params;
    if (!mongoose.isValidObjectId(id)) return res.status(400).json({ error: "Invalid ID" });
    const excel = await AdminExcel.findById(id);
    if (!excel) return res.status(404).json({ error: "Excel sheet not found" });
    if (req.body.data !== undefined) excel.data = req.body.data;
    if (req.body.fileName !== undefined) excel.fileName = req.body.fileName;
    await excel.save();
    res.json(excel);
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: "Failed to update excel data" });
  }
});

// Fallback update Excel data without ID
router.put("/excel", auth, requireRole("admin"), async (req, res) => {
  try {
    const excel = await AdminExcel.findOne().sort({ updatedAt: -1 }) || await AdminExcel.create({});
    if (req.body.data !== undefined) excel.data = req.body.data;
    if (req.body.fileName !== undefined) excel.fileName = req.body.fileName;
    await excel.save();
    res.json(excel);
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: "Failed to update excel data" });
  }
});

// Delete specific Excel sheet
router.delete("/excel/:id", auth, requireRole("admin"), async (req, res) => {
  try {
    const { id } = req.params;
    if (!mongoose.isValidObjectId(id)) return res.status(400).json({ error: "Invalid ID" });

    const excel = await AdminExcel.findByIdAndDelete(id);
    if (!excel) return res.status(404).json({ error: "Excel sheet not found" });
    res.json({ success: true });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: "Failed to delete excel sheet" });
  }
});

export default router;
