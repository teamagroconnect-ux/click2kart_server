import express from "express";
import mongoose from "mongoose";
import { auth, requireRole } from "../middleware/auth.js";
import Distributor from "../models/Distributor.js";
import DistributorInventory from "../models/DistributorInventory.js";
import DistributorStockTxn from "../models/DistributorStockTxn.js";
import Customer from "../models/Customer.js";
import Order from "../models/Order.js";
import { sendDistributorWelcome } from "../lib/mailer.js";
import { getUnitDistributorPrice } from "../services/distributorInventory.service.js";

const router = express.Router();

// Admin: list all distributors with quick inventory & order summary
router.get("/", auth, requireRole("admin"), async (req, res) => {
  const items = await Distributor.find({}).select("-password -otp -otpExpiry").sort({ createdAt: -1 }).lean();

  const invAgg = await DistributorInventory.aggregate([
    { $match: { stock: { $gt: 0 } } },
    { $group: { _id: "$distributor", skus: { $sum: 1 }, units: { $sum: "$stock" } } }
  ]);
  const invMap = new Map(invAgg.map((x) => [String(x._id), x]));

  const routedAgg = await Order.aggregate([
    { $match: { orderSource: "RETAILER", assignedDistributor: { $ne: null }, status: { $nin: ["CANCELLED", "RETURNED"] } } },
    {
      $group: {
        _id: "$assignedDistributor",
        ordersCount: { $sum: 1 },
        salesTotal: { $sum: "$totalEstimate" },
        marginTotal: { $sum: "$distributorFinancials.distributorMargin" }
      }
    }
  ]);
  const routedMap = new Map(routedAgg.map((x) => [String(x._id), x]));

  const retailerAgg = await Customer.aggregate([
    { $match: { distributorId: { $ne: null } } },
    { $group: { _id: "$distributorId", count: { $sum: 1 } } }
  ]);
  const retailerMap = new Map(retailerAgg.map((x) => [String(x._id), x.count]));

  const enriched = items.map((d) => {
    const idStr = String(d._id);
    const inv = invMap.get(idStr) || { skus: 0, units: 0 };
    const routed = routedMap.get(idStr) || { ordersCount: 0, salesTotal: 0, marginTotal: 0 };
    return {
      ...d,
      inventorySkus: inv.skus,
      inventoryUnits: inv.units,
      routedOrdersCount: routed.ordersCount,
      routedSalesTotal: routed.salesTotal,
      marginEarned: routed.marginTotal,
      linkedRetailersCount: retailerMap.get(idStr) || 0
    };
  });

  res.json(enriched);
});

// Admin: get single distributor details with read-only inventory, purchase orders, routed orders, and linked retailers
router.get("/:id", auth, requireRole("admin"), async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ error: "invalid_id" });

  const distributor = await Distributor.findById(req.params.id).select("-password -otp -otpExpiry").lean();
  if (!distributor) return res.status(404).json({ error: "not_found" });

  const [linkedRetailers, inventoryDocs, stockTxns, purchaseOrders, routedOrders] = await Promise.all([
    Customer.find({
      $or: [
        { distributorId: distributor._id },
        ...(distributor.inviteCode ? [{ "kyc.distributorInviteCode": distributor.inviteCode }] : [])
      ]
    })
      .select("name email phone kyc isActive isKycComplete createdAt purchaseHistory")
      .sort({ createdAt: -1 })
      .lean(),
    DistributorInventory.find({ distributor: distributor._id })
      .populate("product", "name sku price distributorPrice images variants")
      .sort({ updatedAt: -1 })
      .lean(),
    DistributorStockTxn.find({ distributor: distributor._id })
      .populate("product", "name sku")
      .sort({ createdAt: -1 })
      .limit(50)
      .lean(),
    Order.find({ "distributorBuyer.id": distributor._id, orderSource: "DISTRIBUTOR" })
      .sort({ createdAt: -1 })
      .lean(),
    Order.find({ assignedDistributor: distributor._id, orderSource: "RETAILER" })
      .sort({ createdAt: -1 })
      .lean()
  ]);

  const inventory = inventoryDocs.map((inv) => {
    const p = inv.product;
    const v = inv.variantSku && p?.variants
      ? p.variants.find((vx) => String(vx.sku) === String(inv.variantSku))
      : null;
    return {
      _id: inv._id,
      productId: p?._id || inv.product,
      productName: p?.name || "Product",
      variantSku: inv.variantSku || "",
      image: v?.images?.[0]?.url || p?.images?.[0]?.url || "",
      distributorPrice: getUnitDistributorPrice(p, v),
      retailerPrice: Number(v?.price ?? p?.price ?? 0),
      stock: Number(inv.stock || 0),
      totalPurchased: Number(inv.totalPurchased || 0),
      totalSold: Number(inv.totalSold || 0),
      lastRestockedAt: inv.lastRestockedAt
    };
  });

  const activeRouted = routedOrders.filter((o) => o.status !== "CANCELLED" && o.status !== "RETURNED");
  const totalSales = activeRouted.reduce((sum, o) => sum + Number(o.totalEstimate || 0), 0);
  const totalMargin = activeRouted.reduce((sum, o) => sum + Number(o.distributorFinancials?.distributorMargin || 0), 0);
  const totalPurchased = purchaseOrders
    .filter((o) => o.status !== "CANCELLED")
    .reduce((sum, o) => sum + Number(o.totalEstimate || 0), 0);

  res.json({
    ...distributor,
    totalSales,
    totalMargin,
    totalPurchased,
    inventory,
    stockTxns,
    purchaseOrders,
    routedOrders,
    referredBusinesses: linkedRetailers
  });
});

router.post("/", auth, requireRole("admin"), async (req, res) => {
  const { name, email, phone, password, businessName, city, state, district, pincode, address, gstNumber, panNumber } = req.body || {};
  if (!name) return res.status(400).json({ error: "missing_name" });

  if (email) {
    const existing = await Distributor.findOne({ email: String(email).trim().toLowerCase() });
    if (existing) {
      return res.status(400).json({ error: "email_already_exists" });
    }
  }

  const doc = await Distributor.create({
    name: String(name).trim(),
    email: email ? String(email).trim().toLowerCase() : "",
    phone: phone ? String(phone).trim() : "",
    password: password ? String(password).trim() : undefined,
    businessName: businessName ? String(businessName).trim() : "",
    address: address ? String(address).trim() : "",
    city: city ? String(city).trim() : "",
    district: district ? String(district).trim() : "",
    state: state ? String(state).trim() : "",
    pincode: pincode ? String(pincode).trim() : "",
    gstNumber: gstNumber ? String(gstNumber).trim().toUpperCase() : "",
    panNumber: panNumber ? String(panNumber).trim().toUpperCase() : "",
    isActive: true,
    isVerified: true
  });

  try {
    await sendDistributorWelcome(doc);
  } catch (emailErr) {
    console.error("Failed to send distributor welcome email:", emailErr);
  }

  res.status(201).json(doc);
});

router.put("/:id", auth, requireRole("admin"), async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ error: "invalid_id" });
  const payload = {};
  if (req.body?.name != null) payload.name = String(req.body.name).trim();
  if (req.body?.email != null) {
    const normalizedEmail = String(req.body.email).trim().toLowerCase();
    const existing = await Distributor.findOne({ email: normalizedEmail, _id: { $ne: req.params.id } });
    if (existing) {
      return res.status(400).json({ error: "email_already_exists" });
    }
    payload.email = normalizedEmail;
  }
  if (req.body?.phone != null) payload.phone = String(req.body.phone).trim();
  if (req.body?.password) payload.password = String(req.body.password).trim();
  if (req.body?.isActive != null) payload.isActive = !!req.body.isActive;
  if (req.body?.isVerified != null) payload.isVerified = !!req.body.isVerified;
  if (req.body?.businessName != null) payload.businessName = String(req.body.businessName).trim();
  if (req.body?.address != null) payload.address = String(req.body.address).trim();
  if (req.body?.city != null) payload.city = String(req.body.city).trim();
  if (req.body?.district != null) payload.district = String(req.body.district).trim();
  if (req.body?.state != null) payload.state = String(req.body.state).trim();
  if (req.body?.pincode != null) payload.pincode = String(req.body.pincode).trim();

  const doc = await Distributor.findById(req.params.id);
  if (!doc) return res.status(404).json({ error: "not_found" });
  Object.assign(doc, payload);
  await doc.save();
  res.json(doc);
});

router.put("/:id/approve", auth, requireRole("admin"), async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ error: "invalid_id" });

  const distributor = await Distributor.findById(req.params.id);
  if (!distributor) return res.status(404).json({ error: "not_found" });

  if (!distributor.inviteCode) {
    let code;
    let isUnique = false;
    while (!isUnique) {
      code = Math.floor(1000 + Math.random() * 9000).toString();
      const existing = await Distributor.findOne({ inviteCode: code });
      if (!existing) isUnique = true;
    }
    distributor.inviteCode = code;
  }

  distributor.isActive = true;
  distributor.isVerified = true;
  await distributor.save();

  try {
    await sendDistributorWelcome(distributor);
  } catch (emailErr) {
    console.error("Failed to send distributor welcome email:", emailErr);
  }

  res.json(distributor);
});

router.delete("/:id", auth, requireRole("admin"), async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ error: "invalid_id" });
  await Distributor.findByIdAndDelete(req.params.id);
  res.json({ success: true });
});

export default router;
