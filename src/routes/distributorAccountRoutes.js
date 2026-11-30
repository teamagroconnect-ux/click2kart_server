import express from "express";
import mongoose from "mongoose";
import { auth, requireRole } from "../middleware/auth.js";
import Distributor from "../models/Distributor.js";
import DistributorInventory from "../models/DistributorInventory.js";
import DistributorStockTxn from "../models/DistributorStockTxn.js";
import DistributorTransaction from "../models/DistributorTransaction.js";
import Customer from "../models/Customer.js";
import Order from "../models/Order.js";
import { sendDistributorWelcome, sendEmail, renderMail } from "../lib/mailer.js";
import { getUnitDistributorPrice } from "../services/distributorInventory.service.js";
import { syncDistributorRazorpayAccount } from "../services/razorpayRoute.service.js";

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

// Admin: Easy Split & Payouts Overview (placed before /:id so Express doesn't match "payouts" as :id)
router.get("/payouts/list", auth, requireRole("admin"), async (req, res) => {
  try {
    const [distributors, onHoldAgg] = await Promise.all([
      Distributor.find({})
        .select("name email phone businessName legalBusinessName businessType gstNumber panNumber upiId bankAccount walletPending walletPaid splitPayoutEnabled razorpayAccountId razorpayAccountStatus razorpayLastError isActive isVerified createdAt inviteCode")
        .sort({ createdAt: -1 })
        .lean(),
      Order.aggregate([
        {
          $match: {
            orderSource: "RETAILER",
            assignedDistributor: { $ne: null },
            "splitDetails.enabled": true,
            "splitDetails.status": "ON_HOLD",
            status: { $nin: ["CANCELLED", "RETURNED"] }
          }
        },
        {
          $group: {
            _id: "$assignedDistributor",
            onHoldAmount: { $sum: "$splitDetails.distributorAmount" },
            onHoldCount: { $sum: 1 }
          }
        }
      ])
    ]);

    const holdMap = new Map(onHoldAgg.map((x) => [String(x._id), x]));
    const items = distributors.map((d) => {
      const h = holdMap.get(String(d._id)) || { onHoldAmount: 0, onHoldCount: 0 };
      return {
        ...d,
        walletPending: Number(d.walletPending || 0),
        walletPaid: Number(d.walletPaid || 0),
        onHoldAmount: Number((h.onHoldAmount || 0).toFixed(2)),
        onHoldCount: Number(h.onHoldCount || 0)
      };
    });

    res.json(items);
  } catch (err) {
    console.error("GET /distributor-accounts/payouts/list failed:", err);
    res.status(500).json({ error: "payouts_fetch_failed" });
  }
});

// Admin: All Distributor Wallet & Split Transactions
router.get("/payouts/transactions", auth, requireRole("admin"), async (req, res) => {
  try {
    const txs = await DistributorTransaction.find({})
      .populate("distributor", "name businessName email phone inviteCode")
      .populate("order", "totalEstimate status paymentMethod splitDetails")
      .sort({ createdAt: -1 })
      .limit(200)
      .lean();
    res.json(txs);
  } catch (err) {
    console.error("GET /distributor-accounts/payouts/transactions failed:", err);
    res.status(500).json({ error: "transactions_fetch_failed" });
  }
});

// Admin: Process Manual Payout to Distributor
router.post("/payouts/pay", auth, requireRole("admin"), async (req, res) => {
  const { distributorId, amount, referenceId, note } = req.body || {};
  if (!mongoose.isValidObjectId(distributorId)) return res.status(400).json({ error: "invalid_distributor_id" });

  const payoutAmount = Number(amount);
  if (!Number.isFinite(payoutAmount) || payoutAmount <= 0) {
    return res.status(400).json({ error: "invalid_amount", message: "Payout amount must be greater than zero." });
  }

  try {
    const distributor = await Distributor.findById(distributorId);
    if (!distributor) return res.status(404).json({ error: "distributor_not_found" });

    distributor.walletPending = Math.max(0, Number(distributor.walletPending || 0) - payoutAmount);
    distributor.walletPaid = Number(distributor.walletPaid || 0) + payoutAmount;
    await distributor.save();

    const tx = await DistributorTransaction.create({
      distributor: distributor._id,
      type: "PAYOUT",
      amount: payoutAmount,
      referenceId: referenceId ? String(referenceId).trim() : "",
      note: note ? String(note).trim() : "Manual payout from Admin"
    });

    if (distributor.email) {
      try {
        const html = renderMail({
          heading: "Distributor Payout Processed",
          subheading: `A payout of ₹${payoutAmount.toLocaleString("en-IN")} has been processed to your settlement account.`,
          highlight: `Amount Settled: ₹${payoutAmount.toLocaleString("en-IN")}`,
          blocks: [
            ...(referenceId ? [{ label: "UTR / Reference ID", value: referenceId }] : []),
            { label: "Remaining Pending Wallet", value: `₹${Number(distributor.walletPending).toLocaleString("en-IN")}` },
            { label: "Total Lifetime Settled", value: `₹${Number(distributor.walletPaid).toLocaleString("en-IN")}` },
            ...(note ? [{ label: "Note", value: note }] : [])
          ]
        });
        await sendEmail({
          to: distributor.email,
          subject: `Payout Settled (₹${payoutAmount.toLocaleString("en-IN")}) - ${process.env.COMPANY_NAME || "Click2Kart"}`,
          html
        });
      } catch (mailErr) {
        console.warn("Distributor payout email failed:", mailErr?.message || mailErr);
      }
    }

    res.json({ success: true, transaction: tx, distributor });
  } catch (err) {
    console.error("POST /distributor-accounts/payouts/pay failed:", err);
    res.status(500).json({ error: "payout_failed", message: err.message });
  }
});

// Admin: Deduct / Adjust Distributor Wallet
router.post("/payouts/deduct", auth, requireRole("admin"), async (req, res) => {
  const { distributorId, amount, note, proofImage } = req.body || {};
  if (!mongoose.isValidObjectId(distributorId)) return res.status(400).json({ error: "invalid_distributor_id" });

  const deductAmount = Number(amount);
  if (!Number.isFinite(deductAmount) || deductAmount <= 0) {
    return res.status(400).json({ error: "invalid_amount", message: "Deduction amount must be greater than zero." });
  }

  try {
    const distributor = await Distributor.findById(distributorId);
    if (!distributor) return res.status(404).json({ error: "distributor_not_found" });

    distributor.walletPending = Number(distributor.walletPending || 0) - deductAmount;
    await distributor.save();

    const tx = await DistributorTransaction.create({
      distributor: distributor._id,
      type: "DEDUCTION",
      amount: deductAmount,
      note: note ? String(note).trim() : "Wallet adjustment by Admin",
      proofImage: proofImage || ""
    });

    res.json({ success: true, transaction: tx, distributor });
  } catch (err) {
    console.error("POST /distributor-accounts/payouts/deduct failed:", err);
    res.status(500).json({ error: "deduction_failed", message: err.message });
  }
});

// Admin: Sync / Onboard Distributor Razorpay Route Linked Account
router.post("/:id/razorpay-sync", auth, requireRole("admin"), async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ error: "invalid_id" });
  try {
    const rzpRes = await syncDistributorRazorpayAccount(req.params.id);
    const updated = await Distributor.findById(req.params.id).select("-password -otp -otpExpiry").lean();
    res.json({ success: Boolean(rzpRes.success), razorpay: rzpRes, distributor: updated });
  } catch (err) {
    console.error("POST /distributor-accounts/:id/razorpay-sync failed:", err);
    res.status(500).json({ error: err.message || "razorpay_sync_failed" });
  }
});

// Admin: Approve pending Pickup Address change for a Distributor (SmartOdisha Store workflow)
router.put("/:id/approve-pickup", auth, requireRole("admin"), async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ error: "invalid_id" });
  try {
    const dist = await Distributor.findById(req.params.id);
    if (!dist) return res.status(404).json({ error: "not_found" });

    if (!dist.pendingPickupAddress || !dist.pendingPickupAddress.line1) {
      return res.status(400).json({ error: "no_pending_pickup", message: "No pending pickup address request found." });
    }

    dist.pickupAddress = {
      line1: dist.pendingPickupAddress.line1 || "",
      line2: dist.pendingPickupAddress.line2 || "",
      city: dist.pendingPickupAddress.city || "",
      state: dist.pendingPickupAddress.state || "",
      pincode: dist.pendingPickupAddress.pincode || ""
    };
    if (dist.pendingPickupAddress.pickupName) dist.pickupName = dist.pendingPickupAddress.pickupName;
    if (dist.pendingPickupAddress.pickupPhone) dist.pickupPhone = dist.pendingPickupAddress.pickupPhone;
    if (dist.pendingPickupAddress.delhiveryPickupLocation) {
      dist.delhiveryPickupLocation = dist.pendingPickupAddress.delhiveryPickupLocation;
    }

    dist.pickupAddressStatus = "ACTIVE";
    dist.pendingPickupAddress = null;
    dist.pickupAddressRequestedAt = null;
    await dist.save();

    // Best-effort register updated warehouse in Delhivery
    try {
      const { createDelhiveryWarehouse } = await import("../services/delhivery.service.js");
      const whName =
        dist.delhiveryPickupLocation ||
        `C2K_${dist.pickupName || dist.businessName || dist.name}_${dist.pickupAddress.pincode || String(dist._id).slice(-4)}`
          .toUpperCase()
          .replace(/[^A-Z0-9_]/g, "_")
          .slice(0, 48);
      await createDelhiveryWarehouse({
        name: whName,
        address: `${dist.pickupAddress.line1} ${dist.pickupAddress.line2 || ""}`.trim(),
        city: dist.pickupAddress.city,
        state: dist.pickupAddress.state,
        pincode: dist.pickupAddress.pincode,
        phone: dist.pickupPhone || dist.phone
      });
    } catch {}

    const fresh = await Distributor.findById(dist._id).select("-password -otp -otpExpiry").lean();
    res.json({ success: true, message: "Pickup location approved & activated", distributor: fresh });
  } catch (err) {
    console.error("PUT /distributor-accounts/:id/approve-pickup error:", err);
    res.status(500).json({ error: "approve_pickup_failed" });
  }
});

// Admin: Reject pending Pickup Address change for a Distributor
router.put("/:id/reject-pickup", auth, requireRole("admin"), async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ error: "invalid_id" });
  try {
    const dist = await Distributor.findById(req.params.id);
    if (!dist) return res.status(404).json({ error: "not_found" });

    dist.pickupAddressStatus = dist.pickupAddress?.line1 ? "ACTIVE" : "NOT_SET";
    dist.pendingPickupAddress = null;
    dist.pickupAddressRequestedAt = null;
    await dist.save();

    const fresh = await Distributor.findById(dist._id).select("-password -otp -otpExpiry").lean();
    res.json({ success: true, message: "Pickup address change rejected", distributor: fresh });
  } catch (err) {
    console.error("PUT /distributor-accounts/:id/reject-pickup error:", err);
    res.status(500).json({ error: "reject_pickup_failed" });
  }
});

// Admin: get single distributor details with read-only inventory, purchase orders, routed orders, and linked retailers
router.get("/:id", auth, requireRole("admin"), async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ error: "invalid_id" });

  const distributor = await Distributor.findById(req.params.id).select("-password -otp -otpExpiry").lean();
  if (!distributor) return res.status(404).json({ error: "not_found" });

  const [linkedRetailers, inventoryDocs, stockTxns, purchaseOrders, routedOrders, walletTransactions] = await Promise.all([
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
      .lean(),
    DistributorTransaction.find({ distributor: distributor._id })
      .populate("order", "totalEstimate status paymentMethod splitDetails")
      .sort({ createdAt: -1 })
      .limit(50)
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
  const onHoldAmount = routedOrders
    .filter((o) => o.splitDetails?.enabled && o.splitDetails?.status === "ON_HOLD" && !["CANCELLED", "RETURNED"].includes(o.status))
    .reduce((sum, o) => sum + Number(o.splitDetails?.distributorAmount || 0), 0);

  res.json({
    ...distributor,
    totalSales,
    totalMargin,
    totalPurchased,
    onHoldAmount: Number(onHoldAmount.toFixed(2)),
    inventory,
    stockTxns,
    purchaseOrders,
    routedOrders,
    walletTransactions,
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
  if (req.body?.legalBusinessName != null) payload.legalBusinessName = String(req.body.legalBusinessName).trim();
  if (req.body?.contactName != null) payload.contactName = String(req.body.contactName).trim();
  if (req.body?.businessType != null) payload.businessType = req.body.businessType;
  if (req.body?.gstNumber != null) payload.gstNumber = String(req.body.gstNumber).trim().toUpperCase();
  if (req.body?.panNumber != null) payload.panNumber = String(req.body.panNumber).trim().toUpperCase();
  if (req.body?.upiId != null) payload.upiId = String(req.body.upiId).trim();
  if (req.body?.splitPayoutEnabled != null) payload.splitPayoutEnabled = Boolean(req.body.splitPayoutEnabled);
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
