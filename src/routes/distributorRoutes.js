import express from "express";
import mongoose from "mongoose";
import crypto from "crypto";
import jwt from "jsonwebtoken";
import { auth, requireRole } from "../middleware/auth.js";
import Distributor from "../models/Distributor.js";
import DistributorInventory from "../models/DistributorInventory.js";
import DistributorStockTxn from "../models/DistributorStockTxn.js";
import DistributorTransaction from "../models/DistributorTransaction.js";
import Customer from "../models/Customer.js";
import Product from "../models/Product.js";
import Order from "../models/Order.js";
import Settings from "../models/Settings.js";
import AuditLog from "../models/AuditLog.js";
import razorpay from "../lib/razorpay.js";
import { computeTotals } from "../lib/invoice.js";
import { createBillFromData } from "../lib/billing.js";
import { deductInventoryForOrder } from "../services/inventory.service.js";
import {
  tryCreateDelhiveryShipment,
  createDelhiveryWarehouse,
  generateDelhiveryPackingSlip,
  syncSingleOrderDelhiveryStatus
} from "../services/delhivery.service.js";
import { getUnitDistributorPrice } from "../services/distributorInventory.service.js";
import { syncDistributorRazorpayAccount } from "../services/razorpayRoute.service.js";
import { notifyAdmin } from "../lib/socket.js";
import { sendEmail, renderMail } from "../lib/mailer.js";

const router = express.Router();

const sanitizeProductForDistributor = (p) => {
  const obj = p.toObject ? p.toObject() : { ...p };
  const distPrice = obj.distributorPrice != null ? Number(obj.distributorPrice) : Number(obj.price || 0);
  const retailerPrice = Number(obj.price || 0);
  obj.retailerPrice = retailerPrice;
  obj.price = distPrice;
  obj.distributorPrice = distPrice;
  // Strictly NO bulk discounts for distributors
  obj.bulkDiscountQuantity = 0;
  obj.bulkDiscountPriceReduction = 0;
  obj.bulkTiers = [];
  if (obj.mrp != null && obj.mrp > distPrice) {
    obj.discountPercent = Math.round(((Number(obj.mrp) - distPrice) / Number(obj.mrp)) * 100);
  }
  if (Array.isArray(obj.variants)) {
    obj.variants = obj.variants.map((v) => {
      const vDistPrice = getUnitDistributorPrice(obj, v);
      return {
        ...v,
        retailerPrice: Number(v.price ?? retailerPrice),
        price: vDistPrice,
        distributorPrice: vDistPrice
      };
    });
  }
  return obj;
};

// Distributor: Get own profile and dashboard summary
router.get("/me", auth, requireRole("distributor"), async (req, res) => {
  const distributor = await Distributor.findById(req.user.id).select("-password -otp -otpExpiry").lean();
  if (!distributor) return res.status(404).json({ error: "not_found" });

  const [referredRetailers, inventoryDocs, routedOrders, purchaseOrders] = await Promise.all([
    Customer.find({
      $or: [
        { distributorId: distributor._id },
        ...(distributor.inviteCode ? [{ "kyc.distributorInviteCode": distributor.inviteCode }] : [])
      ]
    })
      .select("name email phone kyc isActive isKycComplete createdAt purchaseHistory")
      .sort({ createdAt: -1 })
      .lean(),
    DistributorInventory.find({ distributor: distributor._id }).lean(),
    Order.find({ assignedDistributor: distributor._id, orderSource: "RETAILER" })
      .sort({ createdAt: -1 })
      .lean(),
    Order.find({ "distributorBuyer.id": distributor._id, orderSource: "DISTRIBUTOR" })
      .sort({ createdAt: -1 })
      .lean()
  ]);

  const totalInventorySkus = inventoryDocs.filter((x) => (x.stock || 0) > 0).length;
  const totalInventoryUnits = inventoryDocs.reduce((s, x) => s + Number(x.stock || 0), 0);

  const activeRoutedOrders = routedOrders.filter((o) => o.status !== "CANCELLED" && o.status !== "RETURNED");
  const totalSales = activeRoutedOrders.reduce((s, o) => s + Number(o.totalEstimate || 0), 0);
  const totalMargin = activeRoutedOrders.reduce((s, o) => s + Number(o.distributorFinancials?.distributorMargin || 0), 0);
  const totalPurchasedAmount = purchaseOrders
    .filter((o) => o.status !== "CANCELLED")
    .reduce((s, o) => s + Number(o.totalEstimate || 0), 0);

  const pendingPackCount = routedOrders.filter((o) => ["CONFIRMED", "PROCESSING"].includes(o.status)).length;
  const walletOnHold = routedOrders
    .filter((o) => o.splitDetails?.enabled && o.splitDetails?.status === "ON_HOLD" && !["CANCELLED", "RETURNED"].includes(o.status))
    .reduce((s, o) => s + Number(o.splitDetails?.distributorAmount || 0), 0);

  res.json({
    ...distributor,
    totalInventorySkus,
    totalInventoryUnits,
    totalSales,
    totalMargin,
    totalPurchasedAmount,
    walletPending: Math.max(0, Number(distributor.walletPending || 0)),
    walletPaid: Number(distributor.walletPaid || 0),
    walletOnHold: Number(walletOnHold.toFixed(2)),
    routedOrdersCount: routedOrders.length,
    pendingPackCount,
    purchaseOrdersCount: purchaseOrders.length,
    referredRetailers,
    recentRoutedOrders: routedOrders.slice(0, 10),
    recentPurchaseOrders: purchaseOrders.slice(0, 10)
  });
});

// Distributor: Update own profile (supports Pickup Location Approval Workflow + Razorpay Route KYC/Bank auto-sync)
router.put("/profile", auth, requireRole("distributor"), async (req, res) => {
  const distributor = await Distributor.findById(req.user.id);
  if (!distributor) return res.status(404).json({ error: "not_found" });

  const {
    name, phone, whatsappNumber, bloodGroup, address, city, district, state,
    pincode, bankAccount, profilePicture, dob, panCard, aadhaarCard,
    businessName, legalBusinessName, contactName, businessType, cinNumber,
    gstNumber, panNumber, upiId, splitPayoutEnabled, autoSyncRazorpay,
    pickupAddress, pickupName, pickupPhone, delhiveryPickupLocation, currentPassword
  } = req.body || {};

  const cleanStr = (v) => (v != null ? String(v).trim() : "");

  // Check if Pickup Location fields are being modified
  const isPickupAddressObjSent = pickupAddress && typeof pickupAddress === "object";
  const pickupAddressDiff =
    isPickupAddressObjSent &&
    (cleanStr(pickupAddress.line1) !== cleanStr(distributor.pickupAddress?.line1) ||
      cleanStr(pickupAddress.line2) !== cleanStr(distributor.pickupAddress?.line2) ||
      cleanStr(pickupAddress.city) !== cleanStr(distributor.pickupAddress?.city) ||
      cleanStr(pickupAddress.state) !== cleanStr(distributor.pickupAddress?.state) ||
      cleanStr(pickupAddress.pincode) !== cleanStr(distributor.pickupAddress?.pincode));

  const isPickupMetaChanged =
    (pickupName !== undefined && cleanStr(pickupName) !== cleanStr(distributor.pickupName)) ||
    (pickupPhone !== undefined && cleanStr(pickupPhone) !== cleanStr(distributor.pickupPhone)) ||
    (delhiveryPickupLocation !== undefined &&
      cleanStr(delhiveryPickupLocation) !== cleanStr(distributor.delhiveryPickupLocation));

  const isPickupChanged = Boolean(pickupAddressDiff || isPickupMetaChanged);
  const hasExistingActivePickup = Boolean(distributor.pickupAddress?.line1 && distributor.pickupAddress?.pincode);

  // Changing an existing active pickup location requires current password verification (SmartOdisha rule)
  if (isPickupChanged && hasExistingActivePickup) {
    if (!currentPassword) {
      return res.status(400).json({
        error: "current_password_required",
        message: "Current password is required to submit a pickup location change."
      });
    }
    if (distributor.password) {
      const ok = await distributor.comparePassword(currentPassword);
      if (!ok) {
        return res.status(401).json({
          error: "invalid_password",
          message: "Invalid current password."
        });
      }
    }
  }

  if (name != null) distributor.name = String(name).trim();
  if (phone != null) distributor.phone = String(phone).trim();
  if (whatsappNumber != null) distributor.whatsappNumber = String(whatsappNumber).trim();
  if (bloodGroup != null) distributor.bloodGroup = String(bloodGroup).trim().toUpperCase();
  if (address != null) distributor.address = String(address).trim();
  if (city != null) distributor.city = String(city).trim();
  if (district != null) distributor.district = String(district).trim();
  if (state != null) distributor.state = String(state).trim();
  if (pincode != null) distributor.pincode = String(pincode).trim();
  if (bankAccount != null && typeof bankAccount === "object") {
    distributor.bankAccount = {
      ...(distributor.bankAccount?.toObject?.() || distributor.bankAccount || {}),
      accountHolder: bankAccount.accountHolder != null ? String(bankAccount.accountHolder).trim() : (distributor.bankAccount?.accountHolder || ""),
      accountNumber: bankAccount.accountNumber != null ? String(bankAccount.accountNumber).trim() : (distributor.bankAccount?.accountNumber || ""),
      ifscCode: bankAccount.ifscCode != null ? String(bankAccount.ifscCode).trim().toUpperCase() : (distributor.bankAccount?.ifscCode || ""),
      bankName: bankAccount.bankName != null ? String(bankAccount.bankName).trim() : (distributor.bankAccount?.bankName || ""),
      branch: bankAccount.branch != null ? String(bankAccount.branch).trim() : (distributor.bankAccount?.branch || ""),
      accountType: bankAccount.accountType === "SAVINGS" ? "SAVINGS" : "CURRENT"
    };
  }
  if (profilePicture != null) distributor.profilePicture = String(profilePicture).trim();
  if (dob != null) distributor.dob = new Date(dob);
  if (panCard != null) distributor.panCard = String(panCard).trim();
  if (aadhaarCard != null) distributor.aadhaarCard = String(aadhaarCard).trim();
  if (businessName != null) distributor.businessName = String(businessName).trim();
  if (legalBusinessName != null) distributor.legalBusinessName = String(legalBusinessName).trim();
  if (contactName != null) distributor.contactName = String(contactName).trim();
  if (businessType != null && ["INDIVIDUAL", "PROPRIETORSHIP", "PARTNERSHIP", "PRIVATE_LIMITED", "LLP"].includes(businessType)) {
    distributor.businessType = businessType;
  }
  if (cinNumber != null) distributor.cinNumber = String(cinNumber).trim().toUpperCase();
  if (gstNumber != null) distributor.gstNumber = String(gstNumber).trim().toUpperCase();
  if (panNumber != null) distributor.panNumber = String(panNumber).trim().toUpperCase();
  if (upiId != null) distributor.upiId = String(upiId).trim();
  if (splitPayoutEnabled != null) distributor.splitPayoutEnabled = Boolean(splitPayoutEnabled);

  // Apply Pickup Location logic (First-time instant activation vs Pending Admin Approval)
  let pickupPendingApproval = false;
  if (isPickupChanged) {
    const nextAddr = isPickupAddressObjSent
      ? {
          line1: cleanStr(pickupAddress.line1),
          line2: cleanStr(pickupAddress.line2),
          city: cleanStr(pickupAddress.city),
          state: cleanStr(pickupAddress.state),
          pincode: cleanStr(pickupAddress.pincode)
        }
      : {
          line1: distributor.pickupAddress?.line1 || "",
          line2: distributor.pickupAddress?.line2 || "",
          city: distributor.pickupAddress?.city || "",
          state: distributor.pickupAddress?.state || "",
          pincode: distributor.pickupAddress?.pincode || ""
        };

    if (!hasExistingActivePickup) {
      distributor.pickupAddress = nextAddr;
      if (pickupName !== undefined) distributor.pickupName = cleanStr(pickupName);
      if (pickupPhone !== undefined) distributor.pickupPhone = cleanStr(pickupPhone);
      if (delhiveryPickupLocation !== undefined) {
        distributor.delhiveryPickupLocation = cleanStr(delhiveryPickupLocation);
      }
      distributor.pickupAddressStatus = nextAddr.line1 && nextAddr.pincode ? "ACTIVE" : "NOT_SET";
      distributor.pendingPickupAddress = null;
      distributor.pickupAddressRequestedAt = null;

      if (distributor.pickupAddressStatus === "ACTIVE") {
        const whName =
          distributor.delhiveryPickupLocation ||
          `C2K_${distributor.pickupName || distributor.businessName || distributor.name}_${nextAddr.pincode}`
            .toUpperCase()
            .replace(/[^A-Z0-9_]/g, "_")
            .slice(0, 48);
        try {
          await createDelhiveryWarehouse({
            name: whName,
            address: `${nextAddr.line1} ${nextAddr.line2 || ""}`.trim(),
            city: nextAddr.city,
            state: nextAddr.state,
            pincode: nextAddr.pincode,
            phone: distributor.pickupPhone || distributor.phone
          });
        } catch {}
      }
    } else {
      distributor.pendingPickupAddress = {
        ...nextAddr,
        pickupName: pickupName !== undefined ? cleanStr(pickupName) : (distributor.pickupName || ""),
        pickupPhone: pickupPhone !== undefined ? cleanStr(pickupPhone) : (distributor.pickupPhone || ""),
        delhiveryPickupLocation:
          delhiveryPickupLocation !== undefined
            ? cleanStr(delhiveryPickupLocation)
            : (distributor.delhiveryPickupLocation || "")
      };
      distributor.pickupAddressStatus = "PENDING_APPROVAL";
      distributor.pickupAddressRequestedAt = new Date();
      pickupPendingApproval = true;
    }
  }

  await distributor.save();

  let gatewaySync = null;
  if (autoSyncRazorpay) {
    try {
      const rzpRes = await syncDistributorRazorpayAccount(distributor);
      gatewaySync = { razorpay: rzpRes };
    } catch (e) {
      gatewaySync = { razorpay: { success: false, error: e.message } };
    }
  }

  const fresh = await Distributor.findById(req.user.id).select("-password -otp -otpExpiry").lean();
  res.json({
    ...fresh,
    pickupPendingApproval,
    ...(pickupPendingApproval
      ? {
          pickupMessage:
            "New pickup location submitted for admin approval. Your current pickup location remains active until approved."
        }
      : {}),
    ...(gatewaySync ? { gatewaySync } : {})
  });
});

// Distributor: Verify & Sync Razorpay Route Linked Account
router.post("/razorpay/sync", auth, requireRole("distributor"), async (req, res) => {
  try {
    const distributor = await Distributor.findById(req.user.id);
    if (!distributor) return res.status(404).json({ error: "not_found" });

    const rzpRes = await syncDistributorRazorpayAccount(distributor);
    const updated = await Distributor.findById(req.user.id).select("-password -otp -otpExpiry").lean();
    res.json({
      success: Boolean(rzpRes.success),
      razorpay: rzpRes,
      distributor: updated
    });
  } catch (err) {
    console.error("POST /distributor/razorpay/sync failed:", err);
    res.status(500).json({ error: err.message || "razorpay_sync_failed" });
  }
});

// Distributor: Wallet, Easy Split Escrow & Settlement Transactions
router.get("/wallet", auth, requireRole("distributor"), async (req, res) => {
  try {
    const [distributor, transactions, onHoldOrders, settings] = await Promise.all([
      Distributor.findById(req.user.id)
        .select("name businessName email phone walletPending walletPaid bankAccount upiId panNumber gstNumber businessType legalBusinessName splitPayoutEnabled razorpayAccountId razorpayAccountStatus razorpayLastError")
        .lean(),
      DistributorTransaction.find({ distributor: req.user.id })
        .populate("order", "totalEstimate status paymentMethod splitDetails createdAt")
        .sort({ createdAt: -1 })
        .limit(100)
        .lean(),
      Order.find({
        assignedDistributor: req.user.id,
        orderSource: "RETAILER",
        "splitDetails.enabled": true,
        "splitDetails.status": "ON_HOLD",
        status: { $nin: ["CANCELLED", "RETURNED"] }
      })
        .select("_id totalEstimate splitDetails status createdAt customer")
        .sort({ createdAt: -1 })
        .lean(),
      Settings.getDefaultSettings()
    ]);

    if (!distributor) return res.status(404).json({ error: "not_found" });

    const onHoldAmount = onHoldOrders.reduce((s, o) => s + Number(o.splitDetails?.distributorAmount || 0), 0);

    res.json({
      walletPending: Math.max(0, Number(distributor.walletPending || 0)),
      walletPaid: Number(distributor.walletPaid || 0),
      onHoldAmount: Number(onHoldAmount.toFixed(2)),
      onHoldOrders,
      distributor,
      transactions,
      easySplitPolicy: {
        easySplitEnabled: Boolean(settings?.easySplitEnabled),
        splitSettlementMode: settings?.splitSettlementMode || "ON_DELIVERY",
        distributorPlatformFeePercent: Number(settings?.distributorPlatformFeePercent || 0)
      }
    });
  } catch (err) {
    console.error("GET /distributor/wallet failed:", err);
    res.status(500).json({ error: "wallet_fetch_failed" });
  }
});

// Distributor: Change password
router.put("/change-password", auth, requireRole("distributor"), async (req, res) => {
  const { currentPassword, newPassword, confirmPassword } = req.body || {};
  if (!newPassword) return res.status(400).json({ error: "missing_fields" });
  if (confirmPassword !== undefined && newPassword !== confirmPassword) {
    return res.status(400).json({ error: "passwords_do_not_match" });
  }
  if (newPassword.length < 6) {
    return res.status(400).json({ error: "password_too_short" });
  }

  const distributor = await Distributor.findById(req.user.id);
  if (!distributor) return res.status(404).json({ error: "not_found" });

  if (distributor.password && currentPassword) {
    const isValid = await distributor.comparePassword(currentPassword);
    if (!isValid) return res.status(401).json({ error: "invalid_password" });
  }

  distributor.password = newPassword;
  await distributor.save();
  res.json({ success: true });
});

// Distributor: Read-Only Inventory (cannot edit manually!)
router.get("/inventory", auth, requireRole("distributor"), async (req, res) => {
  const items = await DistributorInventory.find({ distributor: req.user.id })
    .populate("product", "name slug sku price distributorPrice mrp gst images variants category brand isActive")
    .sort({ updatedAt: -1 })
    .lean();

  const formatted = items.map((inv) => {
    const p = inv.product;
    const v = inv.variantSku && p?.variants
      ? p.variants.find((vx) => String(vx.sku) === String(inv.variantSku))
      : null;
    const vAttrs = v?.attributes instanceof Map ? Object.fromEntries(v.attributes) : (v?.attributes || undefined);
    return {
      _id: inv._id,
      productId: p?._id || inv.product,
      productName: p?.name || "Product",
      variantSku: inv.variantSku || "",
      attributes: vAttrs,
      image: v?.images?.[0]?.url || p?.images?.[0]?.url || "",
      distributorPrice: getUnitDistributorPrice(p, v),
      retailerPrice: Number(v?.price ?? p?.price ?? 0),
      stock: Number(inv.stock || 0),
      totalPurchased: Number(inv.totalPurchased || 0),
      totalSold: Number(inv.totalSold || 0),
      lastRestockedAt: inv.lastRestockedAt,
      updatedAt: inv.updatedAt
    };
  });

  res.json({ items: formatted });
});

// Distributor: Read-Only Stock Transaction History
router.get("/inventory/history", auth, requireRole("distributor"), async (req, res) => {
  const page = Math.max(1, parseInt(req.query.page) || 1);
  const limit = Math.min(100, Math.max(1, parseInt(req.query.limit) || 30));
  const filter = { distributor: req.user.id };
  if (req.query.type && req.query.type !== "ALL") {
    filter.type = req.query.type;
  }

  const [total, items] = await Promise.all([
    DistributorStockTxn.countDocuments(filter),
    DistributorStockTxn.find(filter)
      .populate("product", "name sku images")
      .sort({ createdAt: -1 })
      .skip((page - 1) * limit)
      .limit(limit)
      .lean()
  ]);

  res.json({
    page,
    limit,
    total,
    items: items.map((x) => ({
      _id: x._id,
      productId: x.product?._id || x.product,
      productName: x.product?.name || "Product",
      variantSku: x.variantSku || "",
      type: x.type,
      quantity: x.quantity,
      before: x.before,
      after: x.after,
      refType: x.refType,
      refId: x.refId,
      note: x.note,
      createdAt: x.createdAt
    }))
  });
});

// Distributor: Browse Admin Catalog at Distributor Price (NO bulk discounts)
router.get("/catalog", auth, requireRole("distributor"), async (req, res) => {
  const { q, category, brand, page: _page, limit: _limit } = req.query;
  const page = Math.max(1, parseInt(_page) || 1);
  const limit = Math.min(100, Math.max(1, parseInt(_limit) || 24));

  const query = { isActive: true, isLive: true };
  if (category && mongoose.isValidObjectId(category)) query.category = category;
  if (brand && mongoose.isValidObjectId(brand)) query.brand = brand;
  if (q && String(q).trim()) {
    const esc = String(q).trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    query.$or = [
      { name: { $regex: esc, $options: "i" } },
      { sku: { $regex: esc, $options: "i" } },
      { "variants.sku": { $regex: esc, $options: "i" } }
    ];
  }

  const [total, docs] = await Promise.all([
    Product.countDocuments(query),
    Product.find(query)
      .populate("brand", "name")
      .populate("category", "name")
      .populate("subCategory", "name")
      .sort({ createdAt: -1 })
      .skip((page - 1) * limit)
      .limit(limit)
  ]);

  res.json({
    page,
    limit,
    total,
    items: docs.map(sanitizeProductForDistributor)
  });
});

router.get("/catalog/:idOrSlug", auth, requireRole("distributor"), async (req, res) => {
  const { idOrSlug } = req.params;
  let item = mongoose.isValidObjectId(idOrSlug)
    ? await Product.findById(idOrSlug)
    : await Product.findOne({ slug: idOrSlug });
  if (!item) item = await Product.findOne({ slug: idOrSlug });
  if (!item || !item.isActive || !item.isLive) {
    return res.status(404).json({ error: "not_found" });
  }
  await item.populate("brand", "name");
  await item.populate("category", "name");
  await item.populate("subCategory", "name");
  res.json(sanitizeProductForDistributor(item));
});

// Distributor: View Retailer Orders routed to this Distributor
router.get("/routed-orders", auth, requireRole("distributor"), async (req, res) => {
  const filter = {
    assignedDistributor: req.user.id,
    orderSource: "RETAILER",
    status: { $ne: "PENDING_ADMIN_APPROVAL" }
  };
  if (req.query.status) filter.status = req.query.status;

  const orders = await Order.find(filter).sort({ createdAt: -1 }).lean();
  res.json({ items: orders });
});

// Distributor: Pack routed retailer order (CONFIRMED -> PROCESSING -> PACKED only; Admin handles shipping & payment)
router.patch("/routed-orders/:id/pack-status", auth, requireRole("distributor"), async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ error: "invalid_id" });
  const { status } = req.body || {};
  if (!["PROCESSING", "PACKED"].includes(status)) {
    return res.status(400).json({ error: "invalid_pack_status", message: "Distributors can only update status to PROCESSING or PACKED." });
  }

  const order = await Order.findOne({
    _id: req.params.id,
    assignedDistributor: req.user.id,
    orderSource: "RETAILER"
  });
  if (!order) return res.status(404).json({ error: "not_found" });

  const allowedTransitions = {
    CONFIRMED: new Set(["PROCESSING", "PACKED"]),
    PROCESSING: new Set(["PACKED"])
  };
  const curr = order.status;
  if (!allowedTransitions[curr] || !allowedTransitions[curr].has(status)) {
    return res.status(400).json({
      error: "invalid_transition",
      message: `Cannot change order from ${curr} to ${status}.`
    });
  }

  order.status = status;
  await order.save();

  try {
    await AuditLog.create({
      actorId: req.user.id,
      actorRole: "distributor",
      type: "ORDER_STATUS",
      entityType: "ORDER",
      entityId: order._id.toString(),
      note: `Distributor packing status ${curr} → ${status}`
    });
  } catch {}

  res.json(order);
});

// Distributor: Create Delhivery Shipment for Routed Order (uses Distributor's Pickup Warehouse)
router.post("/routed-orders/:id/shipment/create", auth, requireRole("distributor"), async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ error: "invalid_id" });
  try {
    const order = await Order.findOne({
      _id: req.params.id,
      assignedDistributor: req.user.id,
      orderSource: "RETAILER"
    });
    if (!order) return res.status(404).json({ error: "not_found" });
    if (["CANCELLED", "RETURNED", "DELIVERED", "FULFILLED"].includes(order.status)) {
      return res.status(400).json({ error: "invalid_status", message: `Cannot ship order in ${order.status} status.` });
    }
    if (order.deliveryChannel === "LOCAL_DELIVERY") {
      return res.status(400).json({ error: "local_delivery_order", message: "Order is configured for Local Delivery." });
    }
    if (order.shipping?.waybill) {
      return res.json({
        success: true,
        alreadyExists: true,
        waybill: order.shipping.waybill,
        trackingUrl: order.shipping.trackingUrl,
        order
      });
    }

    const updated = await tryCreateDelhiveryShipment(order, { throwOnError: true });
    try {
      await AuditLog.create({
        actorId: req.user.id,
        actorRole: "distributor",
        type: "ORDER_SHIPMENT_CREATED",
        entityType: "ORDER",
        entityId: order._id.toString(),
        note: `Distributor created Delhivery shipment (Waybill: ${updated?.shipping?.waybill || ""})`
      });
    } catch {}

    return res.json({
      success: true,
      waybill: updated?.shipping?.waybill,
      trackingUrl: updated?.shipping?.trackingUrl,
      order: updated
    });
  } catch (err) {
    console.error("POST /distributor/routed-orders/:id/shipment/create error:", err);
    return res.status(err.statusCode || 400).json({
      error: "shipment_creation_failed",
      message: err.message || "Failed to create Delhivery shipment"
    });
  }
});

// Distributor: Download Delhivery Shipping Label / Packing Slip PDF (supports Bearer or ?token=)
router.get("/routed-orders/:id/shipment/label", async (req, res) => {
  try {
    let tokenStr = "";
    const authHeader = req.headers.authorization || "";
    if (authHeader.startsWith("Bearer ")) tokenStr = authHeader.slice(7);
    else if (req.query.token) tokenStr = String(req.query.token);

    if (!tokenStr) return res.status(401).json({ error: "unauthorized" });
    let payload;
    try {
      payload = jwt.verify(tokenStr, process.env.JWT_SECRET);
    } catch {
      return res.status(401).json({ error: "invalid_token" });
    }
    if (!["distributor", "admin"].includes(payload.role)) {
      return res.status(403).json({ error: "forbidden" });
    }

    if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ error: "invalid_id" });
    const query =
      payload.role === "admin"
        ? { _id: req.params.id }
        : { _id: req.params.id, assignedDistributor: payload.id, orderSource: "RETAILER" };
    const order = await Order.findOne(query).lean();
    if (!order) return res.status(404).json({ error: "not_found" });

    const waybill = order.shipping?.waybill;
    if (!waybill) return res.status(400).json({ error: "no_waybill", message: "Waybill not generated yet." });

    const labelRes = await generateDelhiveryPackingSlip(waybill);
    if (labelRes.format === "pdf" && labelRes.pdfBuffer) {
      res.setHeader("Content-Type", "application/pdf");
      res.setHeader("Content-Disposition", `inline; filename="label-${waybill}.pdf"`);
      return res.send(labelRes.pdfBuffer);
    }
    return res.json(labelRes.data || labelRes);
  } catch (err) {
    console.error("GET /distributor/routed-orders/:id/shipment/label error:", err);
    return res.status(500).json({ error: "label_generation_failed", message: err.message });
  }
});

// Distributor: Sync live Delhivery tracking for one routed order
router.post("/routed-orders/:id/shipment/sync", auth, requireRole("distributor"), async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ error: "invalid_id" });
  try {
    const order = await Order.findOne({
      _id: req.params.id,
      assignedDistributor: req.user.id,
      orderSource: "RETAILER"
    });
    if (!order) return res.status(404).json({ error: "not_found" });

    const syncRes = await syncSingleOrderDelhiveryStatus(order);
    return res.json({ success: true, ...syncRes, order });
  } catch (err) {
    return res.status(400).json({ error: "sync_failed", message: err.message });
  }
});

// Distributor: Sync live tracking for all active shipped routed orders
router.post("/routed-orders/sync-all", auth, requireRole("distributor"), async (req, res) => {
  try {
    const orders = await Order.find({
      assignedDistributor: req.user.id,
      orderSource: "RETAILER",
      "shipping.waybill": { $exists: true, $ne: "" },
      status: { $nin: ["DELIVERED", "FULFILLED", "CANCELLED", "RETURNED"] }
    });

    let updatedCount = 0;
    for (const ord of orders) {
      try {
        const resSync = await syncSingleOrderDelhiveryStatus(ord);
        if (resSync?.hasChanged) updatedCount++;
      } catch {}
    }

    res.json({ success: true, totalOrders: orders.length, updatedCount });
  } catch (err) {
    res.status(500).json({ error: "bulk_sync_failed", message: err.message });
  }
});

// Distributor: View own Purchase Orders placed to Admin
router.get("/purchase-orders", auth, requireRole("distributor"), async (req, res) => {
  const orders = await Order.find({
    "distributorBuyer.id": req.user.id,
    orderSource: "DISTRIBUTOR"
  })
    .sort({ createdAt: -1 })
    .lean();
  res.json({ items: orders });
});

// Helper to validate Admin stock for Distributor purchase orders
async function validateAdminStockForDistributorPurchase(items) {
  const uniqueIds = [...new Set(items.map((x) => x.productId))];
  const products = await Product.find({ _id: { $in: uniqueIds }, isActive: true });
  if (products.length !== uniqueIds.length) {
    throw Object.assign(new Error("product_not_found"), { statusCode: 400 });
  }

  for (const it of items) {
    const p = products.find((x) => x._id.toString() === String(it.productId));
    if (!p) throw Object.assign(new Error("product_not_found"), { statusCode: 400 });
    const qty = Number(it.quantity || 0);
    if (!Number.isInteger(qty) || qty <= 0) {
      throw Object.assign(new Error("invalid_quantity"), { statusCode: 400 });
    }
    if (it.variantSku) {
      const v = (p.variants || []).find((vx) => vx.sku === String(it.variantSku));
      if (!v || (v.stock || 0) < qty) {
        throw Object.assign(new Error(`Insufficient stock for ${p.name}`), { statusCode: 400 });
      }
    } else if ((p.stock || 0) < qty) {
      throw Object.assign(new Error(`Insufficient stock for ${p.name}`), { statusCode: 400 });
    }
  }
  return products;
}

function buildDistributorShippingAddress(dist) {
  return {
    line1: dist.address || dist.pickupAddress?.line1 || dist.businessName || dist.name || "",
    line2: dist.district || dist.pickupAddress?.line2 || "",
    city: dist.city || dist.pickupAddress?.city || "",
    state: dist.state || dist.pickupAddress?.state || "",
    pincode: dist.pincode || dist.pickupAddress?.pincode || ""
  };
}

// Distributor Purchase Order: Prepare Razorpay Payment (NO bulk discounts, uses distributorPrice)
router.post("/purchase-orders/prepare-payment", auth, requireRole("distributor"), async (req, res) => {
  const { items } = req.body || {};
  if (!Array.isArray(items) || items.length === 0) return res.status(400).json({ error: "no_items" });

  const dist = await Distributor.findById(req.user.id);
  if (!dist || !dist.isActive) return res.status(403).json({ error: "distributor_inactive" });

  try {
    if (!process.env.RAZORPAY_KEY_ID || !process.env.RAZORPAY_KEY_SECRET) {
      return res.status(500).json({ error: "razorpay_not_configured" });
    }
    const products = await validateAdminStockForDistributorPurchase(items);
    const totals = computeTotals(products, items, { pricingRole: "DISTRIBUTOR" });
    const amountPaise = Math.round(totals.total * 100);
    if (!Number.isFinite(amountPaise) || amountPaise <= 0) {
      return res.status(400).json({ error: "invalid_amount" });
    }
    const rp = await razorpay.orders.create({
      amount: amountPaise,
      currency: "INR",
      receipt: `dist_po_${Date.now()}`
    });
    return res.json({
      razorpayOrderId: rp.id,
      amountPaise: rp.amount,
      total: totals.total,
      keyId: process.env.RAZORPAY_KEY_ID
    });
  } catch (err) {
    return res.status(err.statusCode || 500).json({ error: err.message || "payment_initiation_failed" });
  }
});

// Distributor Purchase Order: Create after Razorpay verification
router.post("/purchase-orders/create-after-verify", auth, requireRole("distributor"), async (req, res) => {
  const { razorpay_order_id, razorpay_payment_id, razorpay_signature, items, notes } = req.body || {};
  if (!Array.isArray(items) || items.length === 0) return res.status(400).json({ error: "no_items" });

  const exists = await Order.findOne({ razorpayPaymentId: razorpay_payment_id });
  if (exists) return res.status(400).json({ error: "order_already_created" });

  const body = razorpay_order_id + "|" + razorpay_payment_id;
  const expectedSignature = crypto
    .createHmac("sha256", process.env.RAZORPAY_KEY_SECRET)
    .update(body.toString())
    .digest("hex");
  if (expectedSignature !== razorpay_signature) return res.status(400).json({ error: "invalid_signature" });

  const dist = await Distributor.findById(req.user.id);
  if (!dist || !dist.isActive) return res.status(403).json({ error: "distributor_inactive" });

  try {
    const products = await validateAdminStockForDistributorPurchase(items);
    const totals = computeTotals(products, items, { pricingRole: "DISTRIBUTOR" });
    const settings = await Settings.getDefaultSettings();

    const orderItems = totals.items.map((it) => {
      const p = products.find((x) => x._id.toString() === it.product.toString());
      const v = it.variantSku ? (p?.variants || []).find((vx) => vx.sku === String(it.variantSku)) : null;
      return {
        product: it.product,
        variantSku: it.variantSku ? String(it.variantSku) : "",
        attributes: v ? (v.attributes instanceof Map ? Object.fromEntries(v.attributes) : v.attributes) : undefined,
        name: it.name,
        price: it.price,
        gst: it.gst,
        quantity: it.quantity,
        lineTotal: it.lineTotal,
        image: v?.images?.[0]?.url || p?.images?.[0]?.url || ""
      };
    });

    const doc = await Order.create({
      type: "DISTRIBUTOR_PURCHASE",
      orderSource: "DISTRIBUTOR",
      fulfillmentType: "ADMIN",
      distributorBuyer: {
        id: dist._id,
        name: dist.name,
        phone: dist.phone || "",
        email: dist.email || "",
        businessName: dist.businessName || ""
      },
      customer: {
        name: dist.businessName || dist.name,
        phone: dist.phone || "0000000000",
        email: dist.email || ""
      },
      shippingAddress: buildDistributorShippingAddress(dist),
      pickupAddress: {
        line1: settings.pickupLine1 || "",
        line2: settings.pickupLine2 || "",
        city: settings.pickupCity || "",
        state: settings.pickupState || "",
        pincode: settings.pickupPincode || "",
        country: settings.pickupCountry || "India"
      },
      pickupLocationName: settings.pickupName || process.env.DELHIVERY_PICKUP_LOCATION || "",
      sellerGst: settings.companyGst || "",
      items: orderItems,
      totalEstimate: totals.total,
      status: "CONFIRMED",
      paymentMethod: "RAZORPAY",
      paymentStatus: "PAID",
      razorpayOrderId: razorpay_order_id,
      razorpayPaymentId: razorpay_payment_id,
      razorpaySignature: razorpay_signature,
      notes: notes || ""
    });

    await deductInventoryForOrder(doc, { id: dist._id.toString(), role: "distributor" });

    try {
      await createBillFromData({
        customerData: { phone: doc.customer.phone, name: doc.customer.name, email: doc.customer.email },
        items: doc.items.map((it) => ({ product: it.product, variantSku: it.variantSku || undefined, quantity: it.quantity })),
        paymentType: "RAZORPAY",
        existingOrderId: doc._id
      });
    } catch (billErr) {
      console.error("Distributor purchase auto-billing failed:", billErr);
    }

    try { await tryCreateDelhiveryShipment(doc); } catch {}
    notifyAdmin("new_distributor_order", doc);

    return res.status(201).json({ success: true, order: doc, orderId: doc._id });
  } catch (err) {
    return res.status(err.statusCode || 500).json({ error: err.message || "order_create_failed" });
  }
});

// Distributor Purchase Order: Cash / Offline or Manual Bank Transfer
router.post("/purchase-orders", auth, requireRole("distributor"), async (req, res) => {
  const { items, paymentMethod = "CASH", utr, note, notes } = req.body || {};
  if (!Array.isArray(items) || items.length === 0) return res.status(400).json({ error: "no_items" });
  if (!["CASH", "MANUAL"].includes(paymentMethod)) {
    return res.status(400).json({ error: "invalid_payment_method" });
  }

  const dist = await Distributor.findById(req.user.id);
  if (!dist || !dist.isActive) return res.status(403).json({ error: "distributor_inactive" });

  try {
    const products = await validateAdminStockForDistributorPurchase(items);
    const totals = computeTotals(products, items, { pricingRole: "DISTRIBUTOR" });
    const settings = await Settings.getDefaultSettings();

    const orderItems = totals.items.map((it) => {
      const p = products.find((x) => x._id.toString() === it.product.toString());
      const v = it.variantSku ? (p?.variants || []).find((vx) => vx.sku === String(it.variantSku)) : null;
      return {
        product: it.product,
        variantSku: it.variantSku ? String(it.variantSku) : "",
        attributes: v ? (v.attributes instanceof Map ? Object.fromEntries(v.attributes) : v.attributes) : undefined,
        name: it.name,
        price: it.price,
        gst: it.gst,
        quantity: it.quantity,
        lineTotal: it.lineTotal,
        image: v?.images?.[0]?.url || p?.images?.[0]?.url || ""
      };
    });

    const isManual = paymentMethod === "MANUAL";
    const doc = await Order.create({
      type: "DISTRIBUTOR_PURCHASE",
      orderSource: "DISTRIBUTOR",
      fulfillmentType: "ADMIN",
      distributorBuyer: {
        id: dist._id,
        name: dist.name,
        phone: dist.phone || "",
        email: dist.email || "",
        businessName: dist.businessName || ""
      },
      customer: {
        name: dist.businessName || dist.name,
        phone: dist.phone || "0000000000",
        email: dist.email || ""
      },
      shippingAddress: buildDistributorShippingAddress(dist),
      pickupAddress: {
        line1: settings.pickupLine1 || "",
        line2: settings.pickupLine2 || "",
        city: settings.pickupCity || "",
        state: settings.pickupState || "",
        pincode: settings.pickupPincode || "",
        country: settings.pickupCountry || "India"
      },
      pickupLocationName: settings.pickupName || process.env.DELHIVERY_PICKUP_LOCATION || "",
      sellerGst: settings.companyGst || "",
      items: orderItems,
      totalEstimate: totals.total,
      status: isManual ? "PENDING_ADMIN_APPROVAL" : "PENDING_CASH_APPROVAL",
      paymentMethod,
      paymentStatus: isManual ? "PAYMENT_SUBMITTED" : "PENDING",
      manualPayment: isManual
        ? { amountPaid: totals.total, utr: String(utr || ""), note: String(note || "") }
        : undefined,
      notes: notes || note || ""
    });

    await deductInventoryForOrder(doc, { id: dist._id.toString(), role: "distributor" });
    notifyAdmin(isManual ? "new_manual_payment" : "new_offline_order", doc);

    try {
      if (dist.email) {
        const html = renderMail({
          heading: "Stock Purchase Order Submitted",
          subheading: `Your wholesale purchase order #${String(doc._id).slice(-6).toUpperCase()} has been received.`,
          highlight: `Total: ₹${Number(totals.total).toLocaleString("en-IN")}`,
          blocks: [
            { label: "Payment Method", value: paymentMethod },
            { label: "Status", value: doc.status }
          ],
          items: doc.items.map((it) => ({ name: it.name, quantity: it.quantity, price: it.price, lineTotal: it.lineTotal })),
          totals: { subtotal: totals.subtotal, gstTotal: totals.gstTotal, total: totals.total }
        });
        await sendEmail({ to: dist.email, subject: `Purchase Order Placed - ${process.env.COMPANY_NAME || "Click2Kart"}`, html });
      }
    } catch {}

    return res.status(201).json({ success: true, order: doc, orderId: doc._id });
  } catch (err) {
    return res.status(err.statusCode || 500).json({ error: err.message || "order_create_failed" });
  }
});

export default router;
