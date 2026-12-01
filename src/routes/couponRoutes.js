import express from "express";
import mongoose from "mongoose";
import Coupon from "../models/Coupon.js";
import Admin from "../models/Admin.js";
import { auth, requireRole } from "../middleware/auth.js";
import { broadcastToAllCustomers } from "../lib/push.js";

const router = express.Router();

const toUpper = (s) => (s || "").toString().trim().toUpperCase();

router.post("/", auth, requireRole("admin"), async (req, res) => {
  const code = toUpper(req.body?.code);
  const { type, value, minAmount, minOrderValue, maxDiscount, expiryDate, usageLimit, maxTotalSales, isActive } = req.body || {};
  if (!code || !type || value == null || !expiryDate) return res.status(400).json({ error: "missing_fields" });
  const exists = await Coupon.findOne({ code });
  if (exists) return res.status(409).json({ error: "duplicate_code" });

  const doc = await Coupon.create({
    code,
    type,
    value: Number(value),
    minAmount: Number(minAmount || minOrderValue || 0),
    minOrderValue: Number(minOrderValue || minAmount || 0),
    maxDiscount: Number(maxDiscount || 0),
    expiryDate: new Date(expiryDate),
    usageLimit: Number(usageLimit || 0),
    maxTotalSales: Number(maxTotalSales || 0),
    isActive: isActive === false ? false : true
  });

  // Notify every active retailer about the new coupon. Fire-and-forget.
  if (doc.isActive) {
    const off = doc.type === "PERCENT" ? `${doc.value}% off` : `₹${doc.value} off`;
    broadcastToAllCustomers({
      title: "New Coupon 🎟️",
      body: `Use code ${doc.code} for ${off} on your next order.`,
      category: "offers",
      data: { route: "/products" }
    }).catch(() => {});
  }

  res.status(201).json(doc);
});

router.get("/", auth, requireRole("admin"), async (req, res) => {
  const items = await Coupon.find({}).sort({ createdAt: -1 });
  res.json(items);
});

router.put("/:id", auth, requireRole("admin"), async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ error: "invalid_id" });
  const payload = {};
  if (req.body?.code) payload.code = toUpper(req.body.code);
  if (req.body?.type) payload.type = req.body.type;
  if (req.body?.value != null) payload.value = Number(req.body.value);
  if (req.body?.minAmount != null) {
    payload.minAmount = Number(req.body.minAmount);
    payload.minOrderValue = Number(req.body.minAmount);
  }
  if (req.body?.minOrderValue != null) {
    payload.minOrderValue = Number(req.body.minOrderValue);
    payload.minAmount = Number(req.body.minOrderValue);
  }
  if (req.body?.maxDiscount != null) payload.maxDiscount = Number(req.body.maxDiscount);
  if (req.body?.expiryDate) payload.expiryDate = new Date(req.body.expiryDate);
  if (req.body?.usageLimit != null) payload.usageLimit = Number(req.body.usageLimit);
  if (req.body?.isActive != null) payload.isActive = !!req.body.isActive;
  if (req.body?.maxTotalSales != null) payload.maxTotalSales = Number(req.body.maxTotalSales);

  if (payload.code) {
    const dup = await Coupon.findOne({ code: payload.code, _id: { $ne: req.params.id } });
    if (dup) return res.status(409).json({ error: "duplicate_code" });
  }

  const updated = await Coupon.findByIdAndUpdate(req.params.id, payload, { new: true });
  if (!updated) return res.status(404).json({ error: "not_found" });

  res.json(updated);
});

router.post("/validate", auth, async (req, res) => {
  if (req.user?.role === "distributor") {
    return res.status(403).json({ error: "coupons_not_applicable_for_distributors" });
  }
  const code = toUpper(req.body.code);
  const amount = Number(req.body.amount || 0);
  if (!code) return res.status(400).json({ error: "missing_code" });

  const coupon = await Coupon.findOne({ code, isActive: true });
  if (!coupon) return res.status(404).json({ error: "invalid_coupon" });

  if (coupon.expiryDate && new Date() > coupon.expiryDate) {
    return res.status(400).json({ error: "coupon_expired" });
  }

  const minVal = coupon.minOrderValue || coupon.minAmount || 0;
  if (amount < minVal) {
    return res.status(400).json({ error: `min_order_value_not_met:${minVal}` });
  }

  if (coupon.usageLimit > 0 && coupon.usedCount >= coupon.usageLimit) {
    return res.status(400).json({ error: "usage_limit_reached" });
  }

  let discount = coupon.type === "PERCENT" ? (amount * coupon.value) / 100 : coupon.value;
  if (coupon.maxDiscount > 0 && discount > coupon.maxDiscount) {
    discount = coupon.maxDiscount;
  }
  if (discount > amount) discount = amount;

  res.json({
    valid: true,
    code: coupon.code,
    discount,
    payable: amount - discount,
    type: coupon.type,
    value: coupon.value
  });
});

router.delete("/:id", auth, requireRole("admin"), async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ error: "invalid_id" });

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

  const coupon = await Coupon.findById(req.params.id);
  if (!coupon) return res.status(404).json({ error: "not_found" });

  if (coupon.isActive) {
    coupon.isActive = false;
    await coupon.save();
    return res.json({ success: true, message: "disabled", doc: coupon });
  } else {
    await Coupon.findByIdAndDelete(req.params.id);
    return res.json({ success: true, message: "deleted" });
  }
});

export default router;
