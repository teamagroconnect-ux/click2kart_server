import express from "express";
import mongoose from "mongoose";
import jwt from "jsonwebtoken";
import Order from "../models/Order.js";
import Product from "../models/Product.js";
import Customer from "../models/Customer.js";
import Coupon from "../models/Coupon.js";
import { auth, requireRole, requirePermission } from "../middleware/auth.js";
import { computeTotals } from "../lib/invoice.js";
import razorpay from "../lib/razorpay.js";
import crypto from "crypto";
import { createBillFromData } from "../lib/billing.js";
import { sendEmail, renderMail } from "../lib/mailer.js";
import AuditLog from "../models/AuditLog.js";
import { notifyAdmin } from "../lib/socket.js";
import { sendToCustomerId } from "../lib/push.js";
import fetch from "node-fetch";
import axios from "axios";
import Settings from "../models/Settings.js";
import { confirmOrderPayment } from "../services/orderPayment.service.js";
import { deductCreditForOrder, reverseCreditForOrder } from "../services/credit.service.js";
import { syncActiveDelhiveryOrders } from "../services/delhiverySync.service.js";
import { deductInventoryForOrder, restoreInventoryForOrder } from "../services/inventory.service.js";
import {
  splitRetailerItemsByDistributor,
  computeDistributorFinancials,
  addStockToDistributorFromOrder
} from "../services/distributorInventory.service.js";
import {
  buildDistributorRazorpaySplitPlan,
  attachTransferIdFromPayment,
  settleDistributorOrderOnDelivery,
  reverseDistributorWalletOnCancel
} from "../services/razorpayRoute.service.js";
import {
  tryCreateDelhiveryShipment,
  resolveOrderPickupDetails,
  generateDelhiveryPackingSlip,
  syncSingleOrderDelhiveryStatus
} from "../services/delhivery.service.js";

const isAdmin = (req) => {
  try {
    const header = req.headers.authorization || "";
    const [type, token] = header.split(" ");
    if (type === "Bearer" && token) {
      const payload = jwt.verify(token, process.env.JWT_SECRET);
      return payload.role === "admin";
    }
  } catch {}
  return false;
};

const router = express.Router();

const sendRetailerOrderEmail = async ({ order, customer, statusNote }) => {
  try {
    const to = customer?.email || order?.customer?.email;
    if (!to) return;

    let custObj = customer;
    if (!custObj?.availableCredit && (order.customer?.id || customer?._id)) {
      custObj = await Customer.findById(order.customer?.id || customer?._id).lean();
    }

    const company = process.env.COMPANY_NAME || "Click2Kart";
    const clientBase = (process.env.CLIENT_URL || "https://click2kart.net").replace(/\/$/, "");
    const receiptUrl = `${clientBase}/order-confirmation/${order._id}`;

    const creditUsed = Number(order.creditAmountUsed || (order.paymentMethod === "CREDIT" ? order.totalEstimate : 0));
    const isCreditUser = custObj?.isCreditEnabled || creditUsed > 0;

    let creditBlocks = [];
    if (isCreditUser) {
      creditBlocks = [
        { label: "B2B Credit Facility", value: "Active" },
        ...(creditUsed > 0 ? [{ label: "Credit Deducted for Order", value: `₹${creditUsed.toLocaleString("en-IN")}` }] : []),
        { label: "Available Credit Remaining", value: `₹${Number(custObj?.availableCredit || 0).toLocaleString("en-IN")}` },
        { label: "Current Outstanding Balance", value: `₹${Number(custObj?.outstandingBalance || 0).toLocaleString("en-IN")}` },
        { label: "Credit Limit", value: `₹${Number(custObj?.creditLimit || 0).toLocaleString("en-IN")}` }
      ];
    }

    let paymentLabel = "Prepaid";
    if (order.splitPayment?.creditAmount > 0) {
      paymentLabel = `Split Payment (Credit: ₹${order.splitPayment.creditAmount.toLocaleString('en-IN')} + ${order.splitPayment.onlineMethod}: ₹${order.splitPayment.onlineAmount.toLocaleString('en-IN')})`;
    } else if (order.paymentMethod === "CREDIT") {
      paymentLabel = "Retailer Credit (100%)";
    } else if (order.paymentMethod === "COD_20") {
      paymentLabel = `Advance COD (20% Paid: ₹${(order.advancePaidAmount || Math.round(order.totalEstimate * 0.2)).toLocaleString('en-IN')}, Due on Delivery: ₹${(order.codDueAmount || Math.round(order.totalEstimate * 0.8)).toLocaleString('en-IN')})`;
    } else if (order.paymentMethod === "MANUAL") {
      paymentLabel = `Direct Bank Transfer (UTR: ${order.manualPayment?.utr || 'Pending Verification'})`;
    } else if (order.paymentMethod === "RAZORPAY") {
      paymentLabel = "Razorpay Online Payment (Cards/UPI/Netbanking)";
    }

    const isCancelled = order.status === "CANCELLED";

    const blocks = [
      { label: "Order Reference", value: `#${String(order._id).slice(-8).toUpperCase()}` },
      { label: "Order Status", value: order.status },
      { label: "Payment Mode", value: paymentLabel },
      { label: "Payment Status", value: order.paymentStatus || "PENDING" },
      { label: "Delivery Channel", value: order.deliveryChannel === "LOCAL_DELIVERY" ? "Local Direct Delivery" : "Delhivery Express Logistics" },
      { label: "Shipping Address", value: `${order.shippingAddress?.line1 || ""}, ${order.shippingAddress?.city || ""}, ${order.shippingAddress?.state || ""} ${order.shippingAddress?.pincode || ""}`.trim() || "Address on File" },
      ...(statusNote ? [{ label: "Order Note", value: statusNote }] : []),
      ...creditBlocks
    ];

    const receiptButtonHtml = `
      <div style="text-align:center;margin:28px 0;">
        <a href="${receiptUrl}" style="display:inline-block;padding:14px 28px;background:#7c3aed;color:#ffffff;font-size:14px;font-weight:800;text-decoration:none;border-radius:12px;letter-spacing:0.04em;box-shadow:0 4px 16px rgba(124,58,237,0.25);">
          View Full Order Receipt & Invoice
        </a>
      </div>
    `;

    const heading = isCancelled
      ? "Order Cancelled Notice"
      : order.status === "PENDING_ADMIN_APPROVAL"
      ? "Payment Submitted - Awaiting Verification"
      : "Order Confirmation & Tax Receipt";

    const subheading = isCancelled
      ? `Order #${String(order._id).slice(-8).toUpperCase()} was cancelled. ${creditUsed > 0 ? `Credit of ₹${creditUsed.toLocaleString('en-IN')} has been restored to your balance.` : ''}`
      : `Thank you for your order, ${order.customer?.name || custObj?.name || "Retailer"}! Your receipt and account summary are below.`;

    const subtotal = (order.items || []).reduce((s, it) => s + (it.lineTotal || 0), 0);
    const totals = { subtotal, gstTotal: 0, total: order.totalEstimate };

    const rendered = renderMail({
      heading,
      subheading,
      highlight: `Order Total: ₹${Number(order.totalEstimate || 0).toLocaleString("en-IN")}`,
      blocks,
      items: (order.items || []).map(it => ({
        name: it.name,
        quantity: it.quantity,
        price: it.price,
        lineTotal: it.lineTotal
      })),
      totals
    });

    const finalHtml = rendered.includes("<div style=\"margin-top:40px;")
      ? rendered.replace("<div style=\"margin-top:40px;", `${receiptButtonHtml}<div style=\"margin-top:40px;`)
      : `${rendered}${receiptButtonHtml}`;

    const subject = isCancelled
      ? `[CANCELLED] Order #${String(order._id).slice(-8).toUpperCase()} - ${company}`
      : `Order Confirmation #${String(order._id).slice(-8).toUpperCase()} - ${company}`;

    await sendEmail({ to, subject, html: finalHtml });
    console.log(`✅ Order email sent to ${to} for order #${order._id}`);
  } catch (err) {
    console.error("Order notification email failed:", err?.message || err);
  }
};

const validateAndApplyCoupon = async (code, amount) => {
  if (!code) return { discount: 0, finalAmount: amount };
  const c = await Coupon.findOne({ code: code.toUpperCase(), isActive: true });
  if (!c) return { discount: 0, finalAmount: amount };
  const now = new Date();
  if (c.expiryDate && c.expiryDate < now) return { discount: 0, finalAmount: amount };
  if (c.usageLimit > 0 && c.usedCount >= c.usageLimit) return { discount: 0, finalAmount: amount };
  if (amount < (c.minAmount || 0)) return { discount: 0, finalAmount: amount };

  let discount = 0;
  if (c.type === "PERCENT") discount = (amount * c.value) / 100;
  else if (c.type === "FLAT") discount = c.value;
  if (c.maxDiscount > 0 && discount > c.maxDiscount) discount = c.maxDiscount;

  if (discount > amount) discount = amount;
  discount = Number(discount.toFixed(2));
  return { discount, finalAmount: Number((amount - discount).toFixed(2)), couponId: c._id, coupon: c };
};

async function buildRoutedOrderGroups({ cust, items, products, couponDiscount = 0 }) {
  // Validate MOQ on all items first
  for (const it of items) {
    const p = products.find(x => x._id.toString() === String(it.productId));
    if (!p) throw Object.assign(new Error("product_not_found"), { statusCode: 400 });
    if (p.minOrderQty && Number(p.minOrderQty) > 0 && Number(it.quantity) < Number(p.minOrderQty)) {
      throw Object.assign(new Error(`MOQ_not_met:${p.minOrderQty}`), { statusCode: 400 });
    }
  }

  const { distributor, distributorItems, adminItems } = await splitRetailerItemsByDistributor(cust, items, products);

  // Validate Admin Product stock ONLY for items routed to Admin (accounting for duplicate product lines)
  const adminStockRequested = new Map();
  for (const it of adminItems) {
    const p = products.find(x => x._id.toString() === String(it.productId));
    if (!p) throw Object.assign(new Error("product_not_found"), { statusCode: 400 });
    const qty = Number(it.quantity || 0);
    const key = `${p._id}_${it.variantSku || ""}`;
    const totalReq = (adminStockRequested.get(key) || 0) + qty;
    adminStockRequested.set(key, totalReq);
    if (it.variantSku) {
      const v = (p.variants || []).find(vx => vx.sku === String(it.variantSku));
      if (!v || (v.stock || 0) < totalReq) {
        throw Object.assign(new Error(`Insufficient stock for ${p.name}`), { statusCode: 400 });
      }
    } else if ((p.stock || 0) < totalReq) {
      throw Object.assign(new Error(`Insufficient stock for ${p.name}`), { statusCode: 400 });
    }
  }

  const rawGroups = [];
  if (distributor && distributorItems.length > 0) {
    rawGroups.push({
      fulfillmentType: "DISTRIBUTOR",
      assignedDistributor: distributor._id,
      items: distributorItems
    });
  }
  if (adminItems.length > 0) {
    rawGroups.push({
      fulfillmentType: "ADMIN",
      assignedDistributor: null,
      items: adminItems
    });
  }

  const grandGross = rawGroups.reduce((s, g) => {
    const t = computeTotals(products, g.items, { pricingRole: "RETAILER" });
    g.totals = t;
    return s + t.total;
  }, 0);

  let remainingCoupon = Number(couponDiscount || 0);
  const splitGroupId = rawGroups.length > 1 ? new mongoose.Types.ObjectId().toString() : "";

  const groups = rawGroups.map((g, idx) => {
    const isLast = idx === rawGroups.length - 1;
    const shareDiscount = isLast
      ? Number(remainingCoupon.toFixed(2))
      : Number(((grandGross > 0 ? (g.totals.total / grandGross) : 0) * couponDiscount).toFixed(2));
    remainingCoupon = Math.max(0, remainingCoupon - shareDiscount);
    const groupPayable = Number(Math.max(0, g.totals.total - shareDiscount).toFixed(2));

    const orderItems = g.totals.items.map((it) => {
      const p = products.find(x => x._id.toString() === it.product.toString());
      const v = it.variantSku ? (p?.variants || []).find(vx => vx.sku === String(it.variantSku)) : null;
      return {
        product: it.product,
        variantSku: it.variantSku ? String(it.variantSku) : "",
        attributes: v ? (v.attributes instanceof Map ? Object.fromEntries(v.attributes) : v.attributes) : undefined,
        name: it.name,
        price: it.price,
        gst: it.gst,
        quantity: it.quantity,
        lineTotal: it.lineTotal,
        image: (v?.images?.[0]?.url || p?.images?.[0]?.url || "")
      };
    });

    const distributorFinancials = g.fulfillmentType === "DISTRIBUTOR"
      ? computeDistributorFinancials(products, g.totals.items, groupPayable)
      : { retailerTotal: 0, distributorCostTotal: 0, distributorMargin: 0 };

    return {
      fulfillmentType: g.fulfillmentType,
      assignedDistributor: g.assignedDistributor,
      splitGroupId,
      totals: g.totals,
      orderItems,
      couponDiscount: shareDiscount,
      payable: groupPayable,
      distributorFinancials
    };
  });

  return { distributor, groups, splitGroupId };
}

// Create new order
router.post("/", auth, requireRole("customer"), async (req, res) => {
  const { 
    items, 
    notes, 
    paymentMethod,
    deliveryChannel: reqDeliveryChannel,
    couponCode,
    creditTerms
  } = req.body || {};

  if (!Array.isArray(items) || items.length === 0) return res.status(400).json({ error: "no_items" });
  if (!["CASH", "RAZORPAY", "COD_20", "CREDIT"].includes(paymentMethod)) return res.status(400).json({ error: "invalid_payment_method" });

  const cust = await Customer.findById(req.user.id).select(
    "name phone email isKycComplete kyc address distributorId isCreditEnabled creditLimit availableCredit usedCredit outstandingBalance deliverySettings"
  );
  if (!cust) return res.status(404).json({ error: "customer_not_found" });
  if (!cust.isKycComplete || cust.kyc?.status !== "VERIFIED") {
    return res.status(403).json({
      error: "kyc_not_verified",
      kycStatus: cust.kyc?.status || "NOT_SUBMITTED",
      message: cust.kyc?.status === "PENDING_VERIFICATION"
        ? "Wait for some time, your KYC details are in review. It will be verified soon."
        : "Please complete your KYC verification before placing orders."
    });
  }

  // Credit and COD rules:
  if (cust.isCreditEnabled) {
    if (paymentMethod === "COD_20") {
      return res.status(400).json({
        error: "cod_not_allowed_for_credit_retailers",
        message: "Cash on delivery is not available for credit-enabled retailers. Please choose Credit or Razorpay."
      });
    }
  } else {
    if (paymentMethod === "CREDIT") {
      return res.status(403).json({
        error: "credit_not_enabled",
        message: "Credit facility is not enabled for your account."
      });
    }
  }

  // Delivery Channel determination:
  const dSettings = cust.deliverySettings || { delhiveryEnabled: true, localDeliveryEnabled: false };
  let deliveryChannel = "DELHIVERY";
  if (dSettings.delhiveryEnabled && !dSettings.localDeliveryEnabled) {
    deliveryChannel = "DELHIVERY";
  } else if (!dSettings.delhiveryEnabled && dSettings.localDeliveryEnabled) {
    deliveryChannel = "LOCAL_DELIVERY";
  } else if (dSettings.delhiveryEnabled && dSettings.localDeliveryEnabled) {
    deliveryChannel = reqDeliveryChannel === "LOCAL_DELIVERY" ? "LOCAL_DELIVERY" : "DELHIVERY";
  }

  const uniqueIds = [...new Set(items.map((x) => String(x.productId)))];
  const products = await Product.find({ _id: { $in: uniqueIds }, isActive: true });
  if (products.length !== uniqueIds.length) return res.status(400).json({ error: "product_not_found" });

  const totals = computeTotals(products, items, { pricingRole: "RETAILER" });
  const settings = await Settings.getDefaultSettings();
  const minAmount = Number(settings.minimumOrderAmount || 5000);
  if (totals.total < minAmount) {
    return res.status(400).json({ error: "min_order_not_met", minAmount });
  }

  const { discount: coupDiscount, finalAmount: payableTotal, couponId } = await validateAndApplyCoupon(couponCode, totals.total);

  // If paying with Credit: enforce full credit rule
  if (paymentMethod === "CREDIT") {
    const available = Number(cust.availableCredit || 0);
    if (available < payableTotal) {
      return res.status(400).json({
        error: "insufficient_credit",
        message: `Insufficient credit balance. Available: ₹${available.toFixed(2)}, Order Total: ₹${payableTotal.toFixed(2)}. Please pay online via Razorpay.`
      });
    }
  }

  let routed;
  try {
    routed = await buildRoutedOrderGroups({ cust, items, products, couponDiscount: coupDiscount });
  } catch (routeErr) {
    return res.status(routeErr.statusCode || 400).json({ error: routeErr.message || "stock_validation_failed" });
  }

  let razorpayOrder = null;
  let splitPlan = {
    transfers: [],
    distributorSplitDetails: { enabled: false, status: "NONE" }
  };
  if (paymentMethod === "RAZORPAY" || paymentMethod === "COD_20") {
    try {
      const distGrp = routed.groups.find((g) => g.fulfillmentType === "DISTRIBUTOR");
      const admGrp = routed.groups.find((g) => g.fulfillmentType === "ADMIN");
      const distOnline = distGrp
        ? (paymentMethod === "COD_20" ? Number((distGrp.payable * 0.2).toFixed(2)) : distGrp.payable)
        : 0;
      const admOnline = admGrp
        ? (paymentMethod === "COD_20" ? Number((admGrp.payable * 0.2).toFixed(2)) : admGrp.payable)
        : 0;

      splitPlan = buildDistributorRazorpaySplitPlan({
        distributor: routed.distributor,
        distributorOnlineAmount: distOnline,
        adminOnlineAmount: admOnline,
        settings,
        orderRef: routed.splitGroupId || `C2K_${Date.now()}`
      });

      const amountPaise = paymentMethod === "COD_20"
        ? Math.round(payableTotal * 0.2 * 100)
        : Math.round(payableTotal * 100);
      razorpayOrder = await razorpay.orders.create({
        amount: amountPaise,
        currency: "INR",
        receipt: `receipt_${Date.now()}`,
        ...(splitPlan.transfers.length > 0 ? { transfers: splitPlan.transfers } : {})
      });
    } catch (err) {
      console.error("Razorpay Order Creation Failed:", err);
      return res.status(500).json({ error: "payment_initiation_failed" });
    }
  }

  const createdOrders = [];
  for (const grp of routed.groups) {
    const newOrderId = new mongoose.Types.ObjectId();
    let orderStatus = paymentMethod === "CASH" ? "PENDING_CASH_APPROVAL" : "PENDING_PAYMENT";
    let paymentStatus = "PENDING";
    let creditTxnId = undefined;

    if (paymentMethod === "CREDIT") {
      try {
        const { ledger } = await deductCreditForOrder({
          customerId: cust._id,
          orderId: newOrderId,
          orderTotal: grp.payable,
          customerName: cust.name
        });
        creditTxnId = ledger._id;
        orderStatus = "CONFIRMED";
        paymentStatus = "PAID";
      } catch (err) {
        console.error("Credit deduction failed:", err);
        return res.status(400).json({ error: "credit_deduction_failed", message: err.message });
      }
    }

    const pickupInfo = await resolveOrderPickupDetails(
      {
        orderSource: "RETAILER",
        fulfillmentType: grp.fulfillmentType,
        assignedDistributor: grp.assignedDistributor
      },
      settings
    );

    const doc = await Order.create({
      _id: newOrderId,
      orderSource: "RETAILER",
      fulfillmentType: grp.fulfillmentType,
      assignedDistributor: grp.assignedDistributor,
      splitGroupId: grp.splitGroupId,
      distributorFinancials: grp.distributorFinancials,
      splitDetails:
        grp.fulfillmentType === "DISTRIBUTOR" && ["RAZORPAY", "COD_20"].includes(paymentMethod)
          ? splitPlan.distributorSplitDetails
          : { enabled: false, status: "NONE" },
      customer: { id: cust._id, name: cust.name, phone: cust.phone, email: cust.email || "" },
      shippingAddress: {
        line1: cust.kyc?.addressLine1 || cust.address || "",
        line2: cust.kyc?.addressLine2 || "",
        city: cust.kyc?.city || "",
        state: cust.kyc?.state || "",
        pincode: cust.kyc?.pincode || ""
      },
      pickupAddress: pickupInfo.pickupAddress,
      pickupLocationName: pickupInfo.locationName,
      sellerGst: pickupInfo.sellerGst,
      items: grp.orderItems,
      totalEstimate: grp.payable,
      couponCode: couponCode?.toUpperCase() || "",
      couponDiscount: grp.couponDiscount,
      status: orderStatus,
      paymentMethod,
      paymentStatus,
      deliveryChannel,
      localDelivery: deliveryChannel === "LOCAL_DELIVERY" ? { status: "PENDING" } : undefined,
      creditTxnId,
      creditAmountUsed: paymentMethod === "CREDIT" ? grp.payable : 0,
      creditTerms: (paymentMethod === "CREDIT" || creditTxnId) ? (creditTerms || {
        tenureDays: 30,
        autoPaySchedule: "WEEKLY",
        weeklyDebitDay: "MONDAY",
        installmentCount: 4,
        installmentAmount: Math.ceil(grp.payable / 4)
      }) : undefined,
      razorpayOrderId: razorpayOrder?.id,
      notes: notes || "",
      codAdvancePercent: paymentMethod === "COD_20" ? 20 : 0,
      codDueAmount: paymentMethod === "COD_20" ? Number((grp.payable * 0.8).toFixed(2)) : 0,
      userDiscount: { discountType: "PERCENT", value: 0, amount: grp.couponDiscount }
    });

    try {
      await deductInventoryForOrder(doc, { id: cust._id, role: "customer" });
    } catch (stockErr) {
      console.error("Failed to deduct inventory for order:", stockErr);
    }

    if (paymentMethod === "CREDIT") {
      try {
        await createBillFromData({
          customerData: { phone: doc.customer.phone, name: doc.customer.name, email: doc.customer.email },
          items: doc.items.map(it => ({
            product: it.product,
            variantSku: it.variantSku ? String(it.variantSku) : undefined,
            quantity: it.quantity
          })),
          paymentType: "CREDIT",
          existingOrderId: doc._id
        });
      } catch (err) {
        console.error("Auto-billing failed for credit order:", err);
      }

      if (deliveryChannel === "DELHIVERY") {
        try {
          await tryCreateDelhiveryShipment(doc);
        } catch (err) {
          console.error("Auto Delhivery shipment failed for credit order:", err);
        }
      }

      try {
        await sendRetailerOrderEmail({ order: doc, customer: cust });
      } catch {}
    } else if (paymentMethod === "CASH") {
      notifyAdmin("new_offline_order", doc);
      try {
        const to = cust.email || process.env.MAIL_TO || process.env.COMPANY_EMAIL || process.env.MAIL_FROM;
        const html = renderMail({
          heading: "Order Received",
          subheading: "Thanks for your order. We’ve started processing it.",
          highlight: `Order ID: ${doc._id}`,
          blocks: [
            { label: "Total", value: `₹${Number(grp.payable).toLocaleString("en-IN")}` },
            { label: "Payment Method", value: doc.paymentMethod },
            { label: "Fulfillment", value: doc.fulfillmentType === "DISTRIBUTOR" ? "Distributor Inventory" : "Direct Admin" },
            { label: "Status", value: orderStatus }
          ],
          items: doc.items.map(it => ({
            name: it.name,
            quantity: it.quantity,
            price: it.price,
            lineTotal: it.lineTotal
          })),
          totals: { subtotal: grp.totals.subtotal, gstTotal: grp.totals.gstTotal, total: grp.payable }
        });
        if (to) await sendEmail({ to, subject: `Order placed - ${process.env.COMPANY_NAME || "Click2Kart"}`, html });
      } catch {}
    }

    createdOrders.push(doc);
  }

  if (couponId) {
    await Coupon.findByIdAndUpdate(couponId, { $inc: { usedCount: 1 } });
  }

  sendToCustomerId(cust._id, {
    title: "Order placed 🧾",
    body: `Order #${String(createdOrders[0]._id).slice(-6).toUpperCase()} (₹${Number(createdOrders[0].totalEstimate || 0).toLocaleString("en-IN")}) is confirmed.`,
    category: "orders",
    data: { route: `/orders/confirmation/${createdOrders[0]._id}`, orderId: String(createdOrders[0]._id) }
  }).catch(() => {});

  res.status(201).json({
    order: createdOrders[0],
    orders: createdOrders,
    split: createdOrders.length > 1,
    razorpayOrderId: razorpayOrder?.id
  });
});

router.post("/prepare-payment", auth, requireRole("customer"), async (req, res) => {
  const { items, paymentMethod, couponCode, applyCredit } = req.body || {};
  if (!Array.isArray(items) || items.length === 0) return res.status(400).json({ error: "no_items" });
  if (!["RAZORPAY", "COD_20"].includes(paymentMethod)) return res.status(400).json({ error: "invalid_payment_method" });

  const custKyc = await Customer.findById(req.user.id).select("isKycComplete kyc distributorId isCreditEnabled availableCredit");
  if (!custKyc) return res.status(404).json({ error: "customer_not_found" });
  if (!custKyc.isKycComplete || custKyc.kyc?.status !== "VERIFIED") {
    return res.status(403).json({
      error: "kyc_not_verified",
      kycStatus: custKyc.kyc?.status || "NOT_SUBMITTED",
      message: custKyc.kyc?.status === "PENDING_VERIFICATION"
        ? "Wait for some time, your KYC details are in review. It will be verified soon."
        : "Please complete your KYC verification before placing orders."
    });
  }

  try {
    if (!process.env.RAZORPAY_KEY_ID || !process.env.RAZORPAY_KEY_SECRET) {
      return res.status(500).json({ error: "razorpay_not_configured" });
    }
    const uniqueIds = [...new Set(items.map((x) => x.productId))];
    const products = await Product.find({ _id: { $in: uniqueIds }, isActive: true });
    if (products.length !== uniqueIds.length) return res.status(400).json({ error: "product_not_found" });
    const totals = computeTotals(products, items, { pricingRole: "RETAILER" });
    const settings = await Settings.getDefaultSettings();
    const minAmount = Number(settings.minimumOrderAmount || 5000);
    if (totals.total < minAmount) return res.status(400).json({ error: "min_order_not_met", minAmount });

    const { discount: coupDiscount, finalAmount: payableTotal } = await validateAndApplyCoupon(couponCode, totals.total);

    let routed;
    try {
      routed = await buildRoutedOrderGroups({ cust: custKyc, items, products, couponDiscount: coupDiscount });
    } catch (routeErr) {
      return res.status(routeErr.statusCode || 400).json({ error: routeErr.message || "stock_changed" });
    }

    let creditToUse = 0;
    let netPayable = payableTotal;

    if (applyCredit && paymentMethod === "RAZORPAY") {
      if (custKyc?.isCreditEnabled && (custKyc.availableCredit || 0) > 0) {
        creditToUse = Math.min(Number(custKyc.availableCredit || 0), payableTotal);
        netPayable = Math.max(0, payableTotal - creditToUse);
      }
    }

    // Allocate credit across routed groups using the exact same formula as create-after-verify
    let remainingCredit = creditToUse;
    let distOnline = 0;
    let adminOnline = 0;
    routed.groups.forEach((grp, idx) => {
      const isLast = idx === routed.groups.length - 1;
      let grpCredit = 0;
      if (creditToUse > 0) {
        grpCredit = isLast
          ? Number(remainingCredit.toFixed(2))
          : Number(((payableTotal > 0 ? (grp.payable / payableTotal) : 0) * creditToUse).toFixed(2));
        grpCredit = Math.min(grpCredit, grp.payable, remainingCredit);
        remainingCredit = Math.max(0, remainingCredit - grpCredit);
      }
      const grpOnline = paymentMethod === "COD_20"
        ? Number((grp.payable * 0.2).toFixed(2))
        : Number(Math.max(0, grp.payable - grpCredit).toFixed(2));
      if (grp.fulfillmentType === "DISTRIBUTOR") distOnline += grpOnline;
      else adminOnline += grpOnline;
    });

    const splitPlan = buildDistributorRazorpaySplitPlan({
      distributor: routed.distributor,
      distributorOnlineAmount: distOnline,
      adminOnlineAmount: adminOnline,
      settings,
      orderRef: routed.splitGroupId || `C2K_PREP_${Date.now()}`
    });

    const amountPaise = paymentMethod === "COD_20"
      ? Math.round(payableTotal * 0.2 * 100)
      : Math.round(netPayable * 100);

    if (!Number.isFinite(amountPaise) || amountPaise <= 0) {
      return res.status(400).json({ error: "invalid_amount" });
    }
    const rp = await razorpay.orders.create({
      amount: amountPaise,
      currency: "INR",
      receipt: `prepay_${Date.now()}`,
      ...(splitPlan.transfers.length > 0 ? { transfers: splitPlan.transfers } : {})
    });
    const checksum = crypto.createHash("sha256").update(JSON.stringify({ items, paymentMethod, amountPaise, creditToUse })).digest("hex");
    return res.json({
      keyId: process.env.RAZORPAY_KEY_ID || "",
      razorpayOrderId: rp.id,
      amountPaise: rp.amount,
      creditToUse,
      netPayable,
      easySplitActive: splitPlan.transfers.length > 0,
      checksum
    });
  } catch (e) {
    console.error("Prepare payment failed:", e?.response?.data || e?.message || e);
    return res.status(500).json({ error: "payment_initiation_failed" });
  }
});

// Create Order after payment verification (new flow, supports auto-split Distributor vs Admin)
router.post("/create-after-verify", auth, requireRole("customer"), async (req, res) => {
  const { razorpay_order_id, razorpay_payment_id, razorpay_signature, items, paymentMethod, deliveryChannel: reqDeliveryChannel, notes, couponCode, applyCredit, creditTerms } = req.body || {};
  if (!["RAZORPAY", "COD_20"].includes(paymentMethod)) return res.status(400).json({ error: "invalid_payment_method" });
  if (!Array.isArray(items) || items.length === 0) return res.status(400).json({ error: "no_items" });
  
  const exists = await Order.findOne({ razorpayPaymentId: razorpay_payment_id });
  if (exists) return res.status(400).json({ error: "order_already_created" });

  const body = razorpay_order_id + "|" + razorpay_payment_id;
  const expectedSignature = crypto.createHmac("sha256", process.env.RAZORPAY_KEY_SECRET).update(body.toString()).digest("hex");
  if (expectedSignature !== razorpay_signature) return res.status(400).json({ error: "invalid_signature" });

  const preExisting = await Order.find({ razorpayOrderId: razorpay_order_id });
  if (preExisting && preExisting.length > 0) {
    await confirmOrderPayment({
      razorpayOrderId: razorpay_order_id,
      paymentId: razorpay_payment_id,
      paymentSignature: razorpay_signature,
      source: "FRONTEND_VERIFY"
    });
    return res.json({
      success: true,
      orderId: preExisting[0]._id,
      order: preExisting[0],
      orders: preExisting,
      split: preExisting.length > 1
    });
  }

  const cust = await Customer.findById(req.user.id).select(
    "name phone email isKycComplete kyc address distributorId deliverySettings isCreditEnabled availableCredit creditLimit usedCredit outstandingBalance"
  );
  if (!cust) return res.status(404).json({ error: "customer_not_found" });
  if (!cust.isKycComplete || cust.kyc?.status !== "VERIFIED") {
    return res.status(403).json({
      error: "kyc_not_verified",
      kycStatus: cust.kyc?.status || "NOT_SUBMITTED",
      message: cust.kyc?.status === "PENDING_VERIFICATION"
        ? "Wait for some time, your KYC details are in review. It will be verified soon."
        : "Please complete your KYC verification before placing orders."
    });
  }

  try {
    const uniqueIds = [...new Set(items.map((x) => x.productId))];
    const products = await Product.find({ _id: { $in: uniqueIds }, isActive: true });
    if (products.length !== uniqueIds.length) return res.status(400).json({ error: "product_not_found" });

    const totals = computeTotals(products, items, { pricingRole: "RETAILER" });
    const settings = await Settings.getDefaultSettings();
    const { discount: coupDiscount, finalAmount: payableTotal, couponId } = await validateAndApplyCoupon(couponCode, totals.total);

    let routed;
    try {
      routed = await buildRoutedOrderGroups({ cust, items, products, couponDiscount: coupDiscount });
    } catch (routeErr) {
      return res.status(routeErr.statusCode || 400).json({ error: routeErr.message || "stock_changed" });
    }

    const dSettings = cust.deliverySettings || { delhiveryEnabled: true, localDeliveryEnabled: false };
    let deliveryChannel = "DELHIVERY";
    if (dSettings.delhiveryEnabled && !dSettings.localDeliveryEnabled) {
      deliveryChannel = "DELHIVERY";
    } else if (!dSettings.delhiveryEnabled && dSettings.localDeliveryEnabled) {
      deliveryChannel = "LOCAL_DELIVERY";
    } else if (dSettings.delhiveryEnabled && dSettings.localDeliveryEnabled) {
      deliveryChannel = reqDeliveryChannel === "LOCAL_DELIVERY" ? "LOCAL_DELIVERY" : "DELHIVERY";
    }

    let totalCreditToUse = 0;
    if (applyCredit && paymentMethod === "RAZORPAY" && cust.isCreditEnabled && (cust.availableCredit || 0) > 0) {
      totalCreditToUse = Math.min(Number(cust.availableCredit || 0), payableTotal);
    }

    let remainingCredit = totalCreditToUse;
    const allocatedGroups = routed.groups.map((grp, idx) => {
      const isLast = idx === routed.groups.length - 1;
      let groupCredit = 0;
      if (totalCreditToUse > 0) {
        groupCredit = isLast
          ? Number(remainingCredit.toFixed(2))
          : Number(((payableTotal > 0 ? (grp.payable / payableTotal) : 0) * totalCreditToUse).toFixed(2));
        groupCredit = Math.min(groupCredit, grp.payable, remainingCredit);
        remainingCredit = Math.max(0, remainingCredit - groupCredit);
      }
      const groupOnline = paymentMethod === "COD_20"
        ? Number((grp.payable * 0.2).toFixed(2))
        : Number(Math.max(0, grp.payable - groupCredit).toFixed(2));
      return { grp, groupCredit, groupOnline };
    });

    const distOnlineTotal = allocatedGroups
      .filter((x) => x.grp.fulfillmentType === "DISTRIBUTOR")
      .reduce((s, x) => s + x.groupOnline, 0);
    const adminOnlineTotal = allocatedGroups
      .filter((x) => x.grp.fulfillmentType !== "DISTRIBUTOR")
      .reduce((s, x) => s + x.groupOnline, 0);

    const splitPlan = buildDistributorRazorpaySplitPlan({
      distributor: routed.distributor,
      distributorOnlineAmount: distOnlineTotal,
      adminOnlineAmount: adminOnlineTotal,
      settings,
      orderRef: routed.splitGroupId || razorpay_order_id
    });

    const createdOrders = [];

    for (let idx = 0; idx < allocatedGroups.length; idx++) {
      const { grp, groupCredit } = allocatedGroups[idx];
      const newOrderId = new mongoose.Types.ObjectId();

      let actualGroupCredit = groupCredit;
      let creditTxnId = undefined;
      if (actualGroupCredit > 0) {
        try {
          const { ledger } = await deductCreditForOrder({
            customerId: cust._id,
            orderId: newOrderId,
            orderTotal: actualGroupCredit,
            customerName: cust.name
          });
          creditTxnId = ledger._id;
        } catch (cErr) {
          console.error("Credit deduction in split Razorpay failed:", cErr);
          actualGroupCredit = 0;
        }
      }

      const pickupInfo = await resolveOrderPickupDetails(
        {
          orderSource: "RETAILER",
          fulfillmentType: grp.fulfillmentType,
          assignedDistributor: grp.assignedDistributor
        },
        settings
      );

      const doc = await Order.create({
        _id: newOrderId,
        orderSource: "RETAILER",
        fulfillmentType: grp.fulfillmentType,
        assignedDistributor: grp.assignedDistributor,
        splitGroupId: grp.splitGroupId,
        distributorFinancials: grp.distributorFinancials,
        splitDetails:
          grp.fulfillmentType === "DISTRIBUTOR"
            ? splitPlan.distributorSplitDetails
            : { enabled: false, status: "NONE" },
        customer: { id: cust._id, name: cust.name, phone: cust.phone, email: cust.email || "" },
        shippingAddress: {
          line1: cust.kyc?.addressLine1 || cust.address || "",
          line2: cust.kyc?.addressLine2 || "",
          city: cust.kyc?.city || "",
          state: cust.kyc?.state || "",
          pincode: cust.kyc?.pincode || ""
        },
        pickupAddress: pickupInfo.pickupAddress,
        pickupLocationName: pickupInfo.locationName,
        sellerGst: pickupInfo.sellerGst,
        items: grp.orderItems,
        totalEstimate: grp.payable,
        couponCode: couponCode?.toUpperCase() || "",
        couponDiscount: grp.couponDiscount,
        status: "CONFIRMED",
        paymentMethod: actualGroupCredit > 0 && actualGroupCredit >= grp.payable ? "CREDIT" : paymentMethod,
        paymentStatus: paymentMethod === "COD_20" ? "PARTIAL" : "PAID",
        deliveryChannel,
        localDelivery: deliveryChannel === "LOCAL_DELIVERY" ? { status: "PENDING" } : undefined,
        creditTxnId,
        creditAmountUsed: actualGroupCredit,
        creditTerms: actualGroupCredit > 0 ? (creditTerms || undefined) : undefined,
        splitPayment: actualGroupCredit > 0 ? {
          creditAmount: actualGroupCredit,
          onlineAmount: Math.max(0, grp.payable - actualGroupCredit),
          onlineMethod: "RAZORPAY"
        } : undefined,
        razorpayOrderId: razorpay_order_id,
        razorpayPaymentId: razorpay_payment_id,
        razorpaySignature: razorpay_signature,
        notes: notes || "",
        codAdvancePercent: paymentMethod === "COD_20" ? 20 : 0,
        advancePaidAmount: paymentMethod === "COD_20" ? Number((grp.payable * 0.2).toFixed(2)) : 0,
        codDueAmount: paymentMethod === "COD_20" ? Number((grp.payable * 0.8).toFixed(2)) : 0,
        userDiscount: { discountType: "PERCENT", value: 0, amount: grp.couponDiscount }
      });

      if (doc.splitDetails?.enabled) {
        try {
          await attachTransferIdFromPayment(doc);
        } catch {}
      }

      try {
        await deductInventoryForOrder(doc, { id: cust._id, role: "customer" });
      } catch (stockErr) {
        console.error("Failed to deduct inventory for order:", stockErr);
      }

      try {
        await createBillFromData({
          customerData: { phone: doc.customer.phone, name: doc.customer.name, email: doc.customer.email },
          items: doc.items.map(it => ({
            product: it.product,
            variantSku: it.variantSku ? String(it.variantSku) : undefined,
            quantity: it.quantity
          })),
          paymentType: actualGroupCredit > 0 && actualGroupCredit >= grp.payable ? "CREDIT" : paymentMethod,
          existingOrderId: doc._id
        });
      } catch {}

      try {
        await sendRetailerOrderEmail({ order: doc, customer: cust });
      } catch {}

      if (deliveryChannel === "DELHIVERY") {
        try { await tryCreateDelhiveryShipment(doc); } catch {}
      }

      createdOrders.push(doc);
    }

    if (couponId) {
      await Coupon.findByIdAndUpdate(couponId, { $inc: { usedCount: 1 } });
    }

    return res.json({
      success: true,
      orderId: createdOrders[0]._id,
      order: createdOrders[0],
      orders: createdOrders,
      split: createdOrders.length > 1
    });
  } catch (e) {
    console.error("create-after-verify failed:", e);
    return res.status(500).json({ error: "order_create_failed" });
  }
});

// Verify Razorpay Payment
router.post("/verify-payment", async (req, res) => {
  const { razorpay_order_id, razorpay_payment_id, razorpay_signature, orderId } = req.body || {};
  
  const body = razorpay_order_id + "|" + razorpay_payment_id;
  const expectedSignature = crypto
    .createHmac("sha256", process.env.RAZORPAY_KEY_SECRET)
    .update(body.toString())
    .digest("hex");

  if (expectedSignature !== razorpay_signature) {
    return res.status(400).json({ error: "invalid_signature" });
  }

  let orders = razorpay_order_id ? await Order.find({ razorpayOrderId: razorpay_order_id }) : [];
  if (!orders.length && orderId) {
    const single = await Order.findById(orderId);
    if (single) orders = [single];
  }
  if (!orders.length) return res.status(404).json({ error: "order_not_found" });

  for (const order of orders) {
    if (!order.stockDeducted) {
      try {
        const ids = order.items.map(i => i.product.toString());
        const products = await Product.find({ _id: { $in: ids }, isActive: true });
        for (const it of order.items) {
          const p = products.find(x => x._id.toString() === it.product.toString());
          if (!p) return res.status(400).json({ error: "product_not_found" });
          const qty = Number(it.quantity || 0);
          if (order.fulfillmentType !== "DISTRIBUTOR") {
            if (it.variantSku) {
              const v = (p.variants || []).find(v => v.sku === String(it.variantSku));
              if (!v || (v.stock || 0) < qty) return res.status(400).json({ error: "stock_changed" });
            } else if ((p.stock || 0) < qty) {
              return res.status(400).json({ error: "stock_changed" });
            }
          }
        }
      } catch (e) {
        return res.status(400).json({ error: "revalidation_failed" });
      }
    }

    if (order.paymentMethod === "COD_20") {
      order.paymentStatus = "PARTIAL";
      order.status = "CONFIRMED";
      order.advancePaidAmount = Number((order.totalEstimate * 0.2).toFixed(2));
    } else {
      order.paymentStatus = "PAID";
      order.status = "CONFIRMED";
    }
    order.razorpayPaymentId = razorpay_payment_id;
    order.razorpaySignature = razorpay_signature;
    await order.save();

    if (order.splitDetails?.enabled) {
      try {
        await attachTransferIdFromPayment(order);
      } catch {}
    }

    if (order.paymentMethod === "RAZORPAY") {
      try {
        await createBillFromData({
          customerData: { phone: order.customer.phone, name: order.customer.name, email: order.customer.email },
          items: order.items.map(it => ({ 
            product: it.product, 
            variantSku: it.variantSku ? String(it.variantSku) : undefined, 
            quantity: it.quantity 
          })),
          paymentType: "RAZORPAY",
          existingOrderId: order._id
        });
      } catch (err) {
        console.error("Auto-billing failed after payment:", err);
      }
    }
    try {
      await AuditLog.create({ actorId: "", actorRole: "system", type: "ORDER_STATUS", entityType: "ORDER", entityId: order._id.toString(), note: `Payment verified (${order.paymentMethod})` });
      const to = order.customer?.email || process.env.MAIL_TO || process.env.COMPANY_EMAIL || process.env.MAIL_FROM;
      const paidText = order.paymentMethod === "COD_20"
        ? `Advance Paid: ₹${Number(order.totalEstimate * 0.2).toLocaleString("en-IN")}`
        : `Amount Paid: ₹${Number(order.totalEstimate).toLocaleString("en-IN")}`;
      const html = renderMail({
        heading: "Payment Confirmed",
        subheading: "We’ve confirmed your payment and are preparing your shipment.",
        highlight: `Order ID: ${order._id}`,
        blocks: [
          { label: "Payment Method", value: order.paymentMethod },
          { label: "Payment", value: paidText },
          { label: "Current Status", value: order.status }
        ]
      });
      if (to) await sendEmail({ to, subject: `Payment confirmed - ${process.env.COMPANY_NAME || "Click2Kart"}`, html });
      sendToCustomerId(order.customer?.id, {
        title: "Payment confirmed ✅",
        body: `We received your payment for order #${String(order._id).slice(-6).toUpperCase()}. Preparing your shipment.`,
        category: "orders",
        data: { route: `/orders/confirmation/${order._id}`, orderId: String(order._id) }
      }).catch(() => {});
    } catch {}

    if (order.deliveryChannel === "DELHIVERY") {
      try {
        const base = Number(process.env.SHIPPING_BASE_CHARGE || 0);
        const perKg = Number(process.env.SHIPPING_PER_KG_CHARGE || 0);
        const minCharge = Number(process.env.SHIPPING_MIN_CHARGE || 0);
        const weight = Number(process.env.DELHIVERY_PACKAGE_WEIGHT || 1);
        const amt = Math.max(minCharge, Math.round((base + perKg * weight) * 100) / 100);
        order.shipping_charge = amt;
        order.shipping_discount = amt;
        await order.save();

        const created = await tryCreateDelhiveryShipment(order);
        if (!created) {
          order.shipment_status = "CREATION_FAILED";
          await order.save();
        }
      } catch {}
    }
  }

  res.json({ success: true, message: "payment_verified" });
});

// Manual Payment Submission (UPI/Bank) - create order pending approval (supports auto-split Distributor vs Admin)
router.post("/manual-submit", auth, requireRole("customer"), async (req, res) => {
  const { items, amountPaid, utr, note, codAdvance20, couponCode, deliveryChannel: requestedChannel, applyCredit, creditTerms } = req.body || {};
  if (!Array.isArray(items) || items.length === 0) return res.status(400).json({ error: "no_items" });
  const cust = await Customer.findById(req.user.id).select("name phone email isKycComplete kyc address distributorId deliverySettings isCreditEnabled availableCredit creditLimit usedCredit outstandingBalance");
  if (!cust) return res.status(404).json({ error: "customer_not_found" });
  if (!cust.isKycComplete || cust.kyc?.status !== "VERIFIED") {
    return res.status(403).json({
      error: "kyc_not_verified",
      kycStatus: cust.kyc?.status || "NOT_SUBMITTED",
      message: cust.kyc?.status === "PENDING_VERIFICATION"
        ? "Wait for some time, your KYC details are in review. It will be verified soon."
        : "Please complete your KYC verification before placing orders."
    });
  }
  try {
    const uniqueIds = [...new Set(items.map((x) => String(x.productId)))];
    const products = await Product.find({ _id: { $in: uniqueIds }, isActive: true });
    if (products.length !== uniqueIds.length) return res.status(400).json({ error: "product_not_found" });
    const totals = computeTotals(products, items, { pricingRole: "RETAILER" });
    const settings = await Settings.getDefaultSettings();

    const { discount: coupDiscount, finalAmount: payableTotal, couponId } = await validateAndApplyCoupon(couponCode, totals.total);

    let routed;
    try {
      routed = await buildRoutedOrderGroups({ cust, items, products, couponDiscount: coupDiscount });
    } catch (routeErr) {
      return res.status(routeErr.statusCode || 400).json({ error: routeErr.message || "stock_validation_failed" });
    }

    let deliveryChannel = "DELHIVERY";
    const retailerDelivery = cust.deliverySettings || {};
    if (requestedChannel === "LOCAL_DELIVERY" && retailerDelivery.localDeliveryEnabled) {
      deliveryChannel = "LOCAL_DELIVERY";
    } else if (retailerDelivery.localDeliveryEnabled && !retailerDelivery.delhiveryEnabled) {
      deliveryChannel = "LOCAL_DELIVERY";
    }

    let totalCreditToUse = 0;
    if (applyCredit && cust.isCreditEnabled && (cust.availableCredit || 0) > 0) {
      totalCreditToUse = Math.min(Number(cust.availableCredit || 0), payableTotal);
    }

    let remainingCredit = totalCreditToUse;
    const totalManualPaid = Number(amountPaid || Math.max(0, payableTotal - totalCreditToUse));
    let remainingManual = totalManualPaid;
    const createdOrders = [];

    for (let idx = 0; idx < routed.groups.length; idx++) {
      const grp = routed.groups[idx];
      const isLast = idx === routed.groups.length - 1;
      const newOrderId = new mongoose.Types.ObjectId();

      let groupCredit = 0;
      if (totalCreditToUse > 0) {
        groupCredit = isLast
          ? Number(remainingCredit.toFixed(2))
          : Number(((payableTotal > 0 ? (grp.payable / payableTotal) : 0) * totalCreditToUse).toFixed(2));
        groupCredit = Math.min(groupCredit, grp.payable, remainingCredit);
        remainingCredit = Math.max(0, remainingCredit - groupCredit);
      }

      let creditTxnId = undefined;
      if (groupCredit > 0) {
        try {
          const { ledger } = await deductCreditForOrder({
            customerId: cust._id,
            orderId: newOrderId,
            orderTotal: groupCredit,
            customerName: cust.name
          });
          creditTxnId = ledger._id;
        } catch (cErr) {
          console.error("Credit deduction in manual split failed:", cErr);
          groupCredit = 0;
        }
      }

      const groupManualPaid = isLast
        ? Number(remainingManual.toFixed(2))
        : Number(((payableTotal > 0 ? (grp.payable / payableTotal) : 0) * totalManualPaid).toFixed(2));
      remainingManual = Math.max(0, remainingManual - groupManualPaid);
      const remainingToPay = Math.max(0, grp.payable - groupCredit);

      const pickupInfo = await resolveOrderPickupDetails(
        {
          orderSource: "RETAILER",
          fulfillmentType: grp.fulfillmentType,
          assignedDistributor: grp.assignedDistributor
        },
        settings
      );

      const doc = await Order.create({
        _id: newOrderId,
        orderSource: "RETAILER",
        fulfillmentType: grp.fulfillmentType,
        assignedDistributor: grp.assignedDistributor,
        splitGroupId: grp.splitGroupId,
        distributorFinancials: grp.distributorFinancials,
        customer: { id: cust._id, name: cust.name, phone: cust.phone, email: cust.email || "" },
        shippingAddress: {
          line1: cust.kyc?.addressLine1 || cust.address || "",
          line2: cust.kyc?.addressLine2 || "",
          city: cust.kyc?.city || "",
          state: cust.kyc?.state || "",
          pincode: cust.kyc?.pincode || ""
        },
        pickupAddress: pickupInfo.pickupAddress,
        pickupLocationName: pickupInfo.locationName,
        sellerGst: pickupInfo.sellerGst,
        items: grp.orderItems,
        totalEstimate: grp.payable,
        couponCode: couponCode?.toUpperCase() || "",
        couponDiscount: grp.couponDiscount,
        status: "PENDING_ADMIN_APPROVAL",
        paymentMethod: codAdvance20 ? "COD_20" : "MANUAL",
        paymentStatus: "PAYMENT_SUBMITTED",
        deliveryChannel,
        localDelivery: deliveryChannel === "LOCAL_DELIVERY" ? { status: "PENDING" } : undefined,
        notes: note || "",
        manualPayment: { amountPaid: groupManualPaid, utr: String(utr || ""), note: String(note || "") },
        creditTxnId,
        creditAmountUsed: groupCredit,
        creditTerms: groupCredit > 0 ? (creditTerms || {
          tenureDays: 30,
          autoPaySchedule: "WEEKLY",
          weeklyDebitDay: "MONDAY",
          installmentCount: 4,
          installmentAmount: Math.ceil(groupCredit / 4)
        }) : undefined,
        splitPayment: groupCredit > 0 ? {
          creditAmount: groupCredit,
          onlineAmount: remainingToPay,
          onlineMethod: "MANUAL"
        } : undefined,
        codAdvancePercent: codAdvance20 ? 20 : 0,
        codDueAmount: codAdvance20 ? Number((grp.payable * 0.8).toFixed(2)) : 0,
        userDiscount: { discountType: "PERCENT", value: 0, amount: grp.couponDiscount }
      });

      try {
        await deductInventoryForOrder(doc, { id: cust._id, role: "customer" });
      } catch (stockErr) {
        console.error("Failed to deduct inventory for manual order:", stockErr);
      }

      try {
        notifyAdmin("new_manual_payment", doc);
      } catch {}

      try {
        await sendRetailerOrderEmail({
          order: doc,
          customer: cust,
          statusNote: codAdvance20
            ? "20% COD advance submitted. Our team will verify UTR and dispatch."
            : groupCredit > 0
            ? `Split payment: ₹${groupCredit.toLocaleString('en-IN')} paid via credit, and ₹${remainingToPay.toLocaleString('en-IN')} submitted via bank transfer (UTR: ${utr || '-'}). Awaiting admin verification.`
            : `Bank payment submitted (UTR: ${utr || '-'}). Awaiting admin verification.`
        });
      } catch {}

      createdOrders.push(doc);
    }

    if (couponId) {
      await Coupon.findByIdAndUpdate(couponId, { $inc: { usedCount: 1 } });
    }

    return res.json({
      success: true,
      orderId: createdOrders[0]._id,
      order: createdOrders[0],
      orders: createdOrders,
      split: createdOrders.length > 1
    });
  } catch (err) {
    console.error("manual-submit failed:", err);
    return res.status(500).json({ error: "manual_submit_failed" });
  }
});

// Admin approve manual payment
router.patch("/:id/approve-manual", auth, requirePermission("orders"), async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ error: "invalid_id" });
  const order = await Order.findById(req.params.id);
  if (!order) return res.status(404).json({ error: "not_found" });

  // Prevent duplicate approval
  if (order.status === "CONFIRMED" || order.paymentStatus === "PAID") {
    return res.status(400).json({ error: "already_approved" });
  }

  if (order.paymentMethod === "MANUAL") {
    order.paymentStatus = "PAID";
    order.status = "CONFIRMED";
  } else if (order.paymentMethod === "COD_20") {
    order.paymentStatus = "PARTIAL";
    order.status = "CONFIRMED";
    order.advancePaidAmount = order.manualPayment?.amountPaid || 0;
  } else {
    return res.status(400).json({ error: "not_manual_order" });
  }

  await order.save();

  // Trigger automatic billing only for full online/manual payments when not already billed
  if (order.paymentMethod === "MANUAL" && !order.billId) {
    try {
      const bill = await createBillFromData({
        customerData: { phone: order.customer.phone, name: order.customer.name, email: order.customer.email },
        items: order.items.map(it => ({ product: it.product, variantSku: it.variantSku, quantity: it.quantity })),
        paymentType: "MANUAL",
        existingOrderId: order._id
      });
      if (bill?._id) order.billId = bill._id;
    } catch (err) {
      console.error("Auto-billing failed after manual approval:", err);
    }
  }

  // Auto-create Delhivery shipment only when deliveryChannel is DELHIVERY
  if (order.status === "CONFIRMED" && order.deliveryChannel !== "LOCAL_DELIVERY" && !order.shipping?.waybill) {
    try {
      const base = Number(process.env.SHIPPING_BASE_CHARGE || 0);
      const perKg = Number(process.env.SHIPPING_PER_KG_CHARGE || 0);
      const minCharge = Number(process.env.SHIPPING_MIN_CHARGE || 0);
      const weight = Number(process.env.DELHIVERY_PACKAGE_WEIGHT || 1);
      const variable = perKg * weight;
      const amt = Math.max(minCharge, Math.round((base + variable) * 100) / 100);
      order.shipping_charge = amt;
      order.shipping_discount = amt;
      await order.save();

      const created = await tryCreateDelhiveryShipment(order);
      if (!created) {
        order.shipment_status = "CREATION_FAILED";
        await order.save();
      }
    } catch (err) {
      console.error("Auto-shipment failed after manual approval:", err);
    }
  }

  try {
    const to = order.customer?.email || process.env.MAIL_TO || process.env.COMPANY_EMAIL || process.env.MAIL_FROM;
    const html = renderMail({
      heading: order.paymentMethod === "COD_20" ? "COD Advance Approved" : "Payment Approved",
      subheading: order.paymentMethod === "COD_20" ? "Your 20% COD advance has been verified. We are confirming your order." : "Your payment has been verified. We are confirming your order.",
      highlight: `Order ID: ${order._id}`,
      blocks: [
        { label: "Payment Method", value: order.paymentMethod === "COD_20" ? "COD (20% via Manual UPI/Bank)" : "Manual (UPI/Bank)" },
        { label: "Current Status", value: "CONFIRMED" }
      ]
    });
    if (to) await sendEmail({ to, subject: `Payment approved - ${process.env.COMPANY_NAME || "Click2Kart"}`, html });
    sendToCustomerId(order.customer?.id, {
      title: "Payment approved ✅",
      body: `Your payment for order #${String(order._id).slice(-6).toUpperCase()} is verified. Order confirmed.`,
      category: "orders",
      data: { route: `/orders/confirmation/${order._id}`, orderId: String(order._id) }
    }).catch(() => {});
  } catch {}

  try {
    await AuditLog.create({
      actorId: req.user.id,
      actorRole: req.user.role,
      type: "PAYMENT_VERIFICATION",
      entityType: "ORDER",
      entityId: order._id.toString(),
      note: `Manual payment approved for ${order.paymentMethod}`,
      after: { paymentStatus: order.paymentStatus, status: order.status }
    });
  } catch (err) {
    console.error("Failed to create audit log:", err);
  }

  return res.json({ success: true });
});

// Admin reject manual payment
router.patch("/:id/reject-manual", auth, requirePermission("orders"), async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ error: "invalid_id" });
  const order = await Order.findById(req.params.id);
  if (!order) return res.status(404).json({ error: "not_found" });
  if (order.paymentMethod !== "MANUAL" && order.paymentMethod !== "COD_20") return res.status(400).json({ error: "not_manual_order" });
  
  order.paymentStatus = "FAILED";
  order.status = "CANCELLED";
  order.cancellation = {
    cancelledBy: "Admin",
    reason: "Manual payment rejected by Admin",
    cancelledAt: new Date()
  };
  await order.save();

  // Restore inventory/stock
  try {
    await restoreInventoryForOrder(order, { id: req.user?.id, role: req.user?.role || "admin" }, "Manual payment rejected by Admin");
  } catch (stockErr) {
    console.error("Failed to restore stock on reject-manual:", stockErr);
  }

  try {
    const to = order.customer?.email || process.env.MAIL_TO || process.env.COMPANY_EMAIL || process.env.MAIL_FROM;
    const html = renderMail({
      heading: "Payment Rejected",
      subheading: "We could not verify your payment. Please contact support or resubmit.",
      highlight: `Order ID: ${order._id}`,
      blocks: [
        { label: "Payment Method", value: order.paymentMethod },
        { label: "Current Status", value: "CANCELLED" }
      ]
    });
    if (to) await sendEmail({ to, subject: `Payment rejected - ${process.env.COMPANY_NAME || "Click2Kart"}`, html });
    sendToCustomerId(order.customer?.id, {
      title: "Payment could not be verified ⚠️",
      body: `Order #${String(order._id).slice(-6).toUpperCase()} was cancelled. Please contact support or resubmit the payment.`,
      category: "orders",
      data: { route: `/orders/confirmation/${order._id}`, orderId: String(order._id) }
    }).catch(() => {});
  } catch {}

  try {
    await AuditLog.create({
      actorId: req.user.id,
      actorRole: req.user.role,
      type: "PAYMENT_VERIFICATION",
      entityType: "ORDER",
      entityId: order._id.toString(),
      note: `Manual payment rejected for ${order.paymentMethod}`,
      after: { paymentStatus: order.paymentStatus, status: order.status }
    });
  } catch (err) {
    console.error("Failed to create audit log:", err);
  }

  return res.json({ success: true });
});

// Get manual payment verification history
router.get("/payment-history", auth, requirePermission("orders"), async (req, res) => {
  try {
    const logs = await AuditLog.find({ type: "PAYMENT_VERIFICATION" })
      .sort({ createdAt: -1 })
      .limit(50);
    
    // Enrich with order details
    const orderIds = logs.map(l => l.entityId);
    const orders = await Order.find({ _id: { $in: orderIds } }).select(
      "customer totalEstimate paymentMethod manualPayment orderSource fulfillmentType status paymentStatus distributorBuyer splitDetails"
    );
    
    const enriched = logs.map(log => {
      const order = orders.find(o => o._id.toString() === log.entityId);
      return {
        ...log.toObject(),
        order: order || null
      };
    });

    res.json(enriched);
  } catch (err) {
    res.status(500).json({ error: "failed_to_fetch_history" });
  }
});

// Finalize COD and generate bill (admin)
router.patch("/:id/finalize-cod", auth, requirePermission("orders"), async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ error: "invalid_id" });
  const order = await Order.findById(req.params.id);
  if (!order) return res.status(404).json({ error: "not_found" });

  // Prevent duplicate finalization
  if (order.paymentStatus === "PAID") {
    return res.status(400).json({ error: "already_paid" });
  }

  if (order.paymentMethod !== "COD_20") return res.status(400).json({ error: "not_cod_order" });
  if (order.paymentStatus !== "PARTIAL") return res.status(400).json({ error: "advance_not_paid" });

  order.paymentStatus = "PAID";
  await order.save();

  if (!order.billId) {
    try {
      await createBillFromData({
        customerData: { phone: order.customer.phone, name: order.customer.name, email: order.customer.email },
        items: order.items.map(it => ({ product: it.product, variantSku: it.variantSku, quantity: it.quantity })),
        paymentType: "CASH",
        existingOrderId: order._id
      });
    } catch (err) {
      console.error("Billing failed after COD finalize:", err);
    }
  }
  res.json({ success: true });
});

// Admin approves Cash / Offline Payment
router.patch("/:id/approve-cash", auth, requirePermission("orders"), async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ error: "invalid_id" });
  const order = await Order.findById(req.params.id);
  if (!order) return res.status(404).json({ error: "not_found" });

  // Prevent duplicate approval
  if (order.status === "CONFIRMED" || order.paymentStatus === "PAID") {
    return res.status(400).json({ error: "already_approved" });
  }
  
  // Accept both CASH and COD_20 (for advance verification)
  if (!["CASH", "COD_20"].includes(order.paymentMethod)) {
    return res.status(400).json({ error: "not_a_manual_or_cod_order" });
  }

  if (order.paymentMethod === "CASH") {
    order.paymentStatus = "PAID";
  } else {
    // For COD_20, it's PARTIAL since only advance is paid
    order.paymentStatus = "PARTIAL";
  }
  
  order.status = "CONFIRMED";
  await order.save();

  // Trigger billing immediately upon confirmation when not already billed
  if (!order.billId) {
    try {
      const bill = await createBillFromData({
        customerData: { phone: order.customer.phone, name: order.customer.name, email: order.customer.email },
        items: order.items.map(it => ({ 
          product: it.product, 
          quantity: it.quantity,
          variantSku: it.variantSku 
        })),
        paymentType: order.paymentMethod,
        existingOrderId: order._id
      });
      if (bill?._id) order.billId = bill._id;
    } catch (err) {
      console.error("Billing failed after approval:", err);
    }
  }

  // Trigger Delhivery only if deliveryChannel !== LOCAL_DELIVERY
  if (order.deliveryChannel !== "LOCAL_DELIVERY" && !order.shipping?.waybill) {
    try {
      await tryCreateDelhiveryShipment(order);
    } catch {}
  }

  try {
    await AuditLog.create({
      actorId: req.user.id,
      actorRole: req.user.role,
      type: "PAYMENT_VERIFICATION",
      entityType: "ORDER",
      entityId: order._id.toString(),
      note: `Cash payment approved (${order.orderSource === "DISTRIBUTOR" ? "Distributor PO" : "Retailer Order"})`,
      after: { paymentStatus: order.paymentStatus, status: order.status }
    });
  } catch {}
  
  const fresh = await Order.findById(order._id);
  res.json({ success: true, order: fresh });
});

// Admin rejects Cash / Offline Payment (cancels & restores inventory)
router.patch("/:id/reject-cash", auth, requirePermission("orders"), async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ error: "invalid_id" });
  const order = await Order.findById(req.params.id);
  if (!order) return res.status(404).json({ error: "not_found" });
  if (order.status !== "PENDING_CASH_APPROVAL") {
    return res.status(400).json({ error: "not_pending_cash_approval" });
  }

  order.paymentStatus = "FAILED";
  order.status = "CANCELLED";
  order.cancellation = {
    cancelledBy: "Admin",
    reason: req.body?.reason || "Cash payment rejected by Admin",
    cancelledAt: new Date()
  };
  await order.save();

  try {
    await restoreInventoryForOrder(order, { id: req.user?.id, role: req.user?.role || "admin" }, order.cancellation.reason);
  } catch (stockErr) {
    console.error("Failed to restore stock on reject-cash:", stockErr);
  }

  try {
    await AuditLog.create({
      actorId: req.user.id,
      actorRole: req.user.role,
      type: "PAYMENT_VERIFICATION",
      entityType: "ORDER",
      entityId: order._id.toString(),
      note: `Cash payment rejected (${order.orderSource === "DISTRIBUTOR" ? "Distributor PO" : "Retailer Order"})`,
      after: { paymentStatus: order.paymentStatus, status: order.status }
    });
  } catch {}

  res.json({ success: true, order });
});

router.get("/my-orders", async (req, res) => {
  const { phone } = req.query;
  if (!phone) return res.status(400).json({ error: "missing_phone" });
  const items = await Order.find({ "customer.phone": phone }).sort({ createdAt: -1 });
  res.json(items);
});

router.get("/my", auth, requireRole("customer"), async (req, res) => {
  const cust = await Customer.findById(req.user.id).select("phone email");
  if (!cust) return res.status(404).json({ error: "not_found" });
  const items = await Order.find({ "customer.phone": cust.phone, orderSource: { $ne: "DISTRIBUTOR" } })
    .populate("assignedDistributor", "name businessName")
    .sort({ createdAt: -1 });
  res.json(items);
});

router.get("/my/:id", auth, requireRole("customer"), async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) {
      return res.status(400).json({ error: "invalid_id" });
    }
    const cust = await Customer.findById(req.user.id).lean();
    if (!cust) return res.status(404).json({ error: "customer_not_found" });

    const order = await Order.findById(req.params.id)
      .populate("assignedDistributor", "name businessName phone email")
      .lean();
    if (!order) return res.status(404).json({ error: "order_not_found" });

    // Authorization check
    const cleanPhone = (p) => (p || "").replace(/\D/g, "").slice(-10);
    const isOwner =
      (order.customer?.phone && cleanPhone(order.customer.phone) === cleanPhone(cust.phone)) ||
      (order.customer?.id && String(order.customer.id) === String(cust._id)) ||
      (order.customerId && String(order.customerId) === String(cust._id)) ||
      (order.customer?.email && cust.email && order.customer.email.toLowerCase() === cust.email.toLowerCase());

    if (!isOwner) {
      return res.status(403).json({ error: "unauthorized" });
    }

    // Attach enriched buyer details (address, business, GST, contact)
    const buyerDetails = {
      name: order.customer?.name || cust.name || "Customer",
      businessName: cust.kyc?.businessName || "",
      phone: order.customer?.phone || cust.phone || "",
      whatsappNumber: cust.whatsappNumber || cust.phone || "",
      email: order.customer?.email || cust.email || "",
      gstin: cust.kyc?.gstin || "",
      pan: cust.kyc?.pan || "",
      city: cust.kyc?.city || cust.address || "",
      state: cust.kyc?.state || ""
    };

    // Ensure shipping address fallback
    let shippingAddress = order.shippingAddress || {};
    if (!shippingAddress.line1 && (cust.kyc?.addressLine1 || cust.address)) {
      shippingAddress = {
        line1: cust.kyc?.addressLine1 || cust.address || "",
        line2: cust.kyc?.addressLine2 || "",
        city: cust.kyc?.city || "",
        state: cust.kyc?.state || "",
        pincode: cust.kyc?.pincode || ""
      };
    }

    return res.json({
      ...order,
      buyerDetails,
      shippingAddress
    });
  } catch (err) {
    console.error("Failed to load customer order:", err);
    return res.status(500).json({ error: "server_error" });
  }
});

// Safe receipt endpoint for phone / external link confirmation
router.get("/receipt/:id", async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) {
      return res.status(400).json({ error: "invalid_id" });
    }
    const order = await Order.findById(req.params.id)
      .populate("assignedDistributor", "name businessName")
      .lean();
    if (!order) return res.status(404).json({ error: "order_not_found" });

    // Populate customer info if buyer details not explicitly saved
    let buyerDetails = order.buyerDetails || {};
    let shippingAddress = order.shippingAddress || {};

    if (order.customer?.id && mongoose.isValidObjectId(order.customer.id)) {
      const cust = await Customer.findById(order.customer.id).lean();
      if (cust) {
        if (!buyerDetails.name) {
          buyerDetails = {
            name: cust.name || order.customer?.name || "Valued Retailer",
            businessName: cust.kyc?.businessName || "",
            phone: cust.phone || order.customer?.phone || "",
            whatsappNumber: cust.whatsappNumber || cust.phone || "",
            email: cust.email || order.customer?.email || "",
            gstin: cust.kyc?.gstin || "",
            pan: cust.kyc?.pan || ""
          };
        }
        if (!shippingAddress.line1 && (cust.kyc?.addressLine1 || cust.address)) {
          shippingAddress = {
            line1: cust.kyc?.addressLine1 || cust.address || "",
            line2: cust.kyc?.addressLine2 || "",
            city: cust.kyc?.city || "",
            state: cust.kyc?.state || "",
            pincode: cust.kyc?.pincode || ""
          };
        }
      }
    }

    return res.json({
      ...order,
      buyerDetails,
      shippingAddress
    });
  } catch (err) {
    console.error("Failed to load receipt:", err);
    return res.status(500).json({ error: "server_error" });
  }
});

router.get("/", auth, requirePermission("orders"), async (req, res) => {
  const { status, orderSource, fulfillmentType } = req.query;
  const page = Math.max(1, parseInt(req.query.page) || 1);
  const limit = Math.min(100, Math.max(1, parseInt(req.query.limit) || 20));
  const filter = {};
  if (status) {
    const parts = String(status).split(",").map(s => s.trim()).filter(Boolean);
    filter.status = parts.length > 1 ? { $in: parts } : parts[0];
  } else {
    // By default, exclude orders waiting for manual payment verification
    filter.status = { $ne: "PENDING_ADMIN_APPROVAL" };
  }
  if (orderSource) filter.orderSource = orderSource;
  if (fulfillmentType) filter.fulfillmentType = fulfillmentType;

  const items = await Order.find(filter)
    .populate("assignedDistributor", "name businessName email phone")
    .sort({ createdAt: -1 })
    .skip((page - 1) * limit)
    .limit(limit);
  res.json({ page, limit, count: items.length, items });
});

router.get("/:id", auth, requirePermission("orders"), async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ error: "invalid_id" });
  const doc = await Order.findById(req.params.id).populate("assignedDistributor", "name businessName email phone");
  if (!doc) return res.status(404).json({ error: "not_found" });
  res.json(doc);
});

// Admin update status/LRN
router.patch("/:id/status", auth, requireRole("admin"), async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ error: "invalid_id" });
  const { status, lrn, reason } = req.body || {};
  const order = await Order.findById(req.params.id);
  if (!order) return res.status(404).json({ error: "not_found" });

  if (lrn !== undefined) {
    order.lrn = lrn;
  }

  if (status) {
    const allowed = new Set([
      "NEW",
      "CONFIRMED",
      "PROCESSING",
      "PACKED",
      "SHIPPED",
      "OUT_FOR_DELIVERY",
      "DELIVERED",
      "CANCELLED",
      "RETURNED",
      "FULFILLED"
    ]);
    if (!allowed.has(status)) return res.status(400).json({ error: "invalid_status" });

    const needsDistributorRecovery =
      order.status === "FULFILLED" &&
      status === "DELIVERED" &&
      ((order.orderSource === "DISTRIBUTOR" && !order.distributorStockAdded) ||
        (order.fulfillmentType === "DISTRIBUTOR" && order.splitDetails?.status === "ON_HOLD"));

    const okTransitions = {
      NEW: new Set(["CONFIRMED", "PROCESSING", "PACKED", "SHIPPED", "OUT_FOR_DELIVERY", "DELIVERED", "FULFILLED", "CANCELLED"]),
      PENDING_CASH_APPROVAL: new Set(["CONFIRMED", "CANCELLED"]),
      PENDING_ADMIN_APPROVAL: new Set(["CONFIRMED", "CANCELLED"]),
      CONFIRMED: new Set(["PROCESSING", "PACKED", "SHIPPED", "OUT_FOR_DELIVERY", "DELIVERED", "FULFILLED", "CANCELLED"]),
      PROCESSING: new Set(["PACKED", "SHIPPED", "OUT_FOR_DELIVERY", "DELIVERED", "FULFILLED", "CANCELLED"]),
      PACKED: new Set(["SHIPPED", "OUT_FOR_DELIVERY", "DELIVERED", "FULFILLED", "CANCELLED"]),
      SHIPPED: new Set(["OUT_FOR_DELIVERY", "DELIVERED", "FULFILLED", "RETURNED"]),
      OUT_FOR_DELIVERY: new Set(["DELIVERED", "FULFILLED", "RETURNED"]),
      DELIVERED: new Set(["FULFILLED", "RETURNED"]),
      CANCELLED: new Set([]),
      RETURNED: new Set([]),
      FULFILLED: new Set([])
    };
    const curr = order.status;
    if (!needsDistributorRecovery && (!okTransitions[curr] || !okTransitions[curr].has(status))) {
      return res.status(400).json({
        error: "invalid_transition",
        message: `Cannot transition order from ${curr} to ${status}.`
      });
    }
    order.status = status;

    if (status === "CONFIRMED" && ["CASH", "MANUAL"].includes(order.paymentMethod) && order.paymentStatus !== "PAID") {
      order.paymentStatus = "PAID";
    }
    if (status === "DELIVERED" || status === "FULFILLED") {
      if (["CASH", "CREDIT", "RAZORPAY", "MANUAL"].includes(order.paymentMethod)) {
        order.paymentStatus = "PAID";
      }
      if (order.deliveryChannel === "LOCAL_DELIVERY") {
        order.localDelivery = order.localDelivery || {};
        order.localDelivery.status = "DELIVERED";
        order.localDelivery.deliveredAt = order.localDelivery.deliveredAt || new Date();
      }
      if (order.shipping?.waybill) {
        order.shipping.status = "DELIVERED";
      }
    }

    if (status === "CANCELLED") {
      order.cancellation = {
        cancelledBy: "Admin",
        reason: reason || "Cancelled by administrator",
        cancelledAt: new Date()
      };

      // If paid via CREDIT or split CREDIT, auto-refund/rollback credit
      const creditRefundAmount = Number(order.creditAmountUsed || (order.paymentMethod === "CREDIT" ? order.totalEstimate : (order.splitPayment?.creditAmount || 0)));
      let targetCust = null;
      try {
        targetCust = await Customer.findOne({ $or: [{ phone: order.customer.phone }, { email: order.customer.email }] });
        if (targetCust && creditRefundAmount > 0) {
          await reverseCreditForOrder({
            customerId: targetCust._id,
            orderId: order._id,
            orderTotal: creditRefundAmount,
            reason: `Order cancelled by Admin: ${reason || "Admin Cancellation"}`
          });
          targetCust = await Customer.findById(targetCust._id).lean();
        }
      } catch (revErr) {
        console.error("Credit reversal on admin cancel failed:", revErr);
      }

      // Restore product stock with full StockTxn and AuditLog tracking (Admin or Distributor inventory)
      try {
        await restoreInventoryForOrder(order, { id: req.user?.id, role: req.user?.role || "admin" }, reason || "Cancelled by administrator");
      } catch (stockErr) {
        console.error("Failed to restore stock on admin cancel:", stockErr);
      }

      // Reverse Distributor wallet/split if this routed order was credited before
      try {
        await reverseDistributorWalletOnCancel(order);
      } catch (revDistErr) {
        console.error("Failed to reverse distributor wallet on cancel:", revDistErr);
      }

      // Send cancellation email to retailer/distributor
      try {
        sendRetailerOrderEmail({
          order,
          customer: targetCust,
          statusNote: `Order cancelled by administrator. ${creditRefundAmount > 0 ? `Credit of ₹${creditRefundAmount.toLocaleString('en-IN')} has been restored to your credit account.` : ''}`
        });
      } catch (emailErr) {
        console.error("Failed to send admin cancellation email:", emailErr);
      }
    } else if (status === "RETURNED") {
      try {
        await reverseDistributorWalletOnCancel(order);
      } catch (revDistErr) {
        console.error("Failed to reverse distributor wallet on return:", revDistErr);
      }
    } else if (status === "DELIVERED" || status === "FULFILLED") {
      await order.save();

      if (!order.billId && order.paymentStatus === "PAID") {
        try {
          const bill = await createBillFromData({
            customerData: { phone: order.customer.phone, name: order.customer.name, email: order.customer.email },
            items: order.items.map(it => ({ product: it.product, variantSku: it.variantSku, quantity: it.quantity })),
            paymentType: order.paymentMethod === "COD_20" ? "CASH" : order.paymentMethod,
            existingOrderId: order._id
          });
          if (bill?._id) order.billId = bill._id;
        } catch {}
      }

      if (order.orderSource === "DISTRIBUTOR") {
        try {
          await addStockToDistributorFromOrder(order, { id: req.user?.id, role: req.user?.role || "admin" });
        } catch (distStockErr) {
          console.error("Failed to credit distributor inventory:", distStockErr);
        }
      } else if (order.orderSource === "RETAILER" && order.fulfillmentType === "DISTRIBUTOR") {
        try {
          await settleDistributorOrderOnDelivery(order);
        } catch (distSettleErr) {
          console.error("Failed to settle distributor wallet/split on status update:", distSettleErr);
        }
      }
    }

    try {
      await AuditLog.create({ actorId: req.user?.id || "", actorRole: req.user?.role || "", type: "ORDER_STATUS", entityType: "ORDER", entityId: order._id.toString(), note: `Status ${curr} → ${status}` });
    } catch {}
  }

  await order.save();
  const updated = await Order.findById(order._id);
  if (!updated) return res.status(404).json({ error: "not_found" });
  res.json(updated);
});

// Customer cancel order endpoint
router.post("/:id/cancel", auth, requireRole("customer"), async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ error: "invalid_id" });
  const { reason } = req.body || {};
  const order = await Order.findById(req.params.id);
  if (!order) return res.status(404).json({ error: "not_found" });

  const cust = await Customer.findById(req.user.id).select("phone email name");
  if (!cust) return res.status(404).json({ error: "customer_not_found" });

  // Ownership verification
  const cleanPhone = (p) => (p || "").replace(/\D/g, "").slice(-10);
  const isOwner =
    (cust.phone && cleanPhone(order.customer?.phone) === cleanPhone(cust.phone)) ||
    (order.customer?.id && String(order.customer.id) === String(cust._id)) ||
    (order.customerId && String(order.customerId) === String(cust._id)) ||
    (cust.email && order.customer?.email && order.customer.email.toLowerCase() === cust.email.toLowerCase());

  if (!isOwner) return res.status(403).json({ error: "forbidden", message: "You can only cancel your own orders" });

  // Eligibility verification: cannot cancel if already dispatched/delivered
  const nonCancellable = ["SHIPPED", "OUT_FOR_DELIVERY", "DELIVERED", "FULFILLED", "CANCELLED", "RETURNED"];
  if (nonCancellable.includes(order.status)) {
    return res.status(400).json({
      error: "order_not_cancellable",
      message: `Orders with status '${order.status}' cannot be cancelled directly. Please contact support.`
    });
  }

  const prevStatus = order.status;
  order.status = "CANCELLED";
  order.cancellation = {
    cancelledBy: "Retailer",
    reason: reason || "Cancelled by retailer request",
    cancelledAt: new Date()
  };

  // If paid via CREDIT or split CREDIT, auto-refund/rollback credit
  const creditRefundAmount = Number(order.creditAmountUsed || (order.paymentMethod === "CREDIT" ? order.totalEstimate : (order.splitPayment?.creditAmount || 0)));
  let freshCust = cust;
  if (creditRefundAmount > 0) {
    try {
      await reverseCreditForOrder({
        customerId: cust._id,
        orderId: order._id,
        orderTotal: creditRefundAmount,
        reason: `Order cancelled by Retailer: ${reason || "Retailer Cancellation"}`
      });
      freshCust = await Customer.findById(cust._id).lean();
    } catch (revErr) {
      console.error("Credit reversal on customer cancel failed:", revErr);
    }
  }

  // Restore product stock with full StockTxn and AuditLog tracking
  try {
    await restoreInventoryForOrder(order, { id: cust._id.toString(), role: "customer" }, reason || "Cancelled by retailer request");
  } catch (stockErr) {
    console.error("Failed to restore stock on customer cancel:", stockErr);
  }

  try {
    await reverseDistributorWalletOnCancel(order);
  } catch (revDistErr) {
    console.error("Failed to reverse distributor wallet on customer cancel:", revDistErr);
  }

  try {
    await AuditLog.create({
      actorId: cust._id.toString(),
      actorRole: "customer",
      type: "ORDER_STATUS",
      entityType: "ORDER",
      entityId: order._id.toString(),
      note: `Retailer cancelled order (${prevStatus} → CANCELLED). Reason: ${order.cancellation.reason}`
    });
  } catch {}

  await order.save();

  // Send cancellation confirmation email to retailer
  try {
    sendRetailerOrderEmail({
      order,
      customer: freshCust,
      statusNote: `You have successfully cancelled this order. ${creditRefundAmount > 0 ? `Credit of ₹${creditRefundAmount.toLocaleString('en-IN')} has been restored to your credit balance.` : ''}`
    });
  } catch (emailErr) {
    console.error("Failed to send customer cancellation email:", emailErr);
  }

  res.json({ success: true, message: "Order cancelled successfully", order });
});

// Customer delivery feedback (rating only after order fulfilled)
router.post("/:id/feedback", auth, requireRole("customer"), async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ error: "invalid_id" });
  const r = Number(req.body?.rating);
  if (!Number.isFinite(r) || r < 1 || r > 5) return res.status(400).json({ error: "invalid_rating" });
  const order = await Order.findById(req.params.id);
  if (!order) return res.status(404).json({ error: "not_found" });
  const cust = await Customer.findById(req.user.id).select("phone");
  if (!cust || cust.phone !== order.customer.phone) return res.status(403).json({ error: "forbidden" });
  if (order.status !== "FULFILLED") return res.status(400).json({ error: "not_delivered" });
  order.feedbackRating = r;
  await order.save();
  res.json({ success: true, feedbackRating: r });
});

// Admin: mark as packed
router.patch("/:id/pack", auth, requireRole("admin"), async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ error: "invalid_id" });
  const order = await Order.findById(req.params.id);
  if (!order) return res.status(404).json({ error: "not_found" });
  if (order.status === "CANCELLED") return res.status(400).json({ error: "cancelled_order" });
  order.shipping = order.shipping || {};
  order.shipping.status = "PACKED";
  await order.save();
  res.json({ success: true, order });
});

// Admin: create/update shipment (manual)
router.patch("/:id/ship", auth, requireRole("admin"), async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ error: "invalid_id" });
  const { provider, waybill, trackingUrl } = req.body || {};
  if (!provider || !waybill) return res.status(400).json({ error: "missing_fields" });
  const order = await Order.findById(req.params.id);
  if (!order) return res.status(404).json({ error: "not_found" });

  // Prevent duplicate shipping
  if (order.status === "SHIPPED") {
    return res.status(400).json({ error: "already_shipped" });
  }

  if (order.status === "CANCELLED") return res.status(400).json({ error: "cancelled_order" });
  order.shipping = order.shipping || {};
  order.shipping.provider = String(provider);
  order.shipping.waybill = String(waybill);
  order.shipping.trackingUrl = trackingUrl || order.shipping.trackingUrl || "";
  order.shipping.status = "SHIPPED";
  const prev = order.status;
  if (prev !== "CONFIRMED" && prev !== "SHIPPED") return res.status(400).json({ error: "invalid_transition" });
  order.status = "SHIPPED";
  await order.save();
  try {
    await AuditLog.create({ actorId: req.user?.id || "", actorRole: req.user?.role || "", type: "ORDER_STATUS", entityType: "ORDER", entityId: order._id.toString(), note: `Status ${prev} → SHIPPED` });
    const to = order.customer?.email || process.env.MAIL_TO || process.env.COMPANY_EMAIL || process.env.MAIL_FROM;
    const html = renderMail({
      heading: "Your Order is Shipped",
      subheading: "We’ve handed your package to our courier partner.",
      highlight: `Order ID: ${order._id}`,
      blocks: [
        { label: "Courier", value: `${order.shipping.provider} • ${order.shipping.waybill}` },
        { label: "Track", value: order.shipping.trackingUrl || "Tracking link will update shortly" },
        { label: "Current Status", value: "SHIPPED" }
      ]
    });
    if (to) await sendEmail({ to, subject: `Order shipped - ${process.env.COMPANY_NAME || "Click2Kart"}`, html });
    sendToCustomerId(order.customer?.id, {
      title: "Order shipped 🚚",
      body: `Order #${String(order._id).slice(-6).toUpperCase()} is on the way${order.shipping?.waybill ? ` (AWB ${order.shipping.waybill})` : ""}.`,
      category: "orders",
      data: { route: `/orders/confirmation/${order._id}`, orderId: String(order._id) }
    }).catch(() => {});
  } catch {}
  res.json({ success: true, order });
});

// Admin: mark delivered and close (works cleanly for any active status, PO recovery, Delhivery or Local Delivery)
router.patch("/:id/deliver", auth, requireRole("admin"), async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ error: "invalid_id" });
  const order = await Order.findById(req.params.id);
  if (!order) return res.status(404).json({ error: "not_found" });
  if (["CANCELLED", "RETURNED"].includes(order.status)) {
    return res.status(400).json({ error: "cancelled_order", message: `Cannot mark a ${order.status} order as delivered.` });
  }

  const prev2 = order.status;
  const activeDeliverable = new Set([
    "NEW",
    "CONFIRMED",
    "PROCESSING",
    "PACKED",
    "SHIPPED",
    "OUT_FOR_DELIVERY",
    "DELIVERED"
  ]);
  const isFulfilledRecovery =
    prev2 === "FULFILLED" &&
    ((order.orderSource === "DISTRIBUTOR" && !order.distributorStockAdded) ||
      (order.fulfillmentType === "DISTRIBUTOR" && order.splitDetails?.status === "ON_HOLD"));

  if (!activeDeliverable.has(prev2) && !isFulfilledRecovery) {
    return res.status(400).json({
      error: "invalid_transition",
      message: `Cannot mark order delivered from status '${prev2}'.`
    });
  }

  order.shipping = order.shipping || {};
  order.shipping.status = "DELIVERED";
  if (order.deliveryChannel === "LOCAL_DELIVERY") {
    order.localDelivery = order.localDelivery || {};
    order.localDelivery.status = "DELIVERED";
    order.localDelivery.deliveredAt = order.localDelivery.deliveredAt || new Date();
  }
  if (["CASH", "CREDIT", "RAZORPAY", "MANUAL"].includes(order.paymentMethod)) {
    order.paymentStatus = "PAID";
  }

  order.status = "DELIVERED";
  await order.save();

  if (!order.billId && order.paymentStatus === "PAID") {
    try {
      const bill = await createBillFromData({
        customerData: { phone: order.customer.phone, name: order.customer.name, email: order.customer.email },
        items: order.items.map(it => ({ product: it.product, variantSku: it.variantSku, quantity: it.quantity })),
        paymentType: order.paymentMethod === "COD_20" ? "CASH" : order.paymentMethod,
        existingOrderId: order._id
      });
      if (bill?._id) order.billId = bill._id;
    } catch {}
  }

  if (order.orderSource === "DISTRIBUTOR") {
    try {
      await addStockToDistributorFromOrder(order, { id: req.user?.id, role: req.user?.role || "admin" });
    } catch (distStockErr) {
      console.error("Failed to credit distributor inventory on deliver:", distStockErr);
    }
  } else if (order.orderSource === "RETAILER" && order.fulfillmentType === "DISTRIBUTOR") {
    try {
      await settleDistributorOrderOnDelivery(order);
    } catch (distSettleErr) {
      console.error("Failed to settle distributor wallet/split on deliver:", distSettleErr);
    }
  }
  try {
    await AuditLog.create({ actorId: req.user?.id || "", actorRole: req.user?.role || "", type: "ORDER_STATUS", entityType: "ORDER", entityId: order._id.toString(), note: `Status ${prev2} → DELIVERED` });
    const to = order.customer?.email || process.env.MAIL_TO || process.env.COMPANY_EMAIL || process.env.MAIL_FROM;
    const baseUrl = process.env.CLIENT_URL || "https://click2kart.net";
    const html = renderMail({
      heading: "Delivered",
      subheading: "Your order has been delivered. We hope you enjoy your purchase! Please take a moment to rate your order and products.",
      highlight: `Order ID: ${order._id}`,
      blocks: [
        { label: "Final Status", value: "DELIVERED" },
        { label: "Waybill", value: order.shipping?.waybill || "-" }
      ],
      items: order.items.map(it => ({
        name: it.name,
        quantity: it.quantity,
        price: it.price,
        lineTotal: it.lineTotal
      })),
      totals: {
        subtotal: order.totalEstimate - (order.gstTotal || 0),
        gstTotal: order.gstTotal || 0,
        total: order.totalEstimate
      }
    });
    // Add the "Rate Us" button to the HTML
    const rateButtonHtml = `
      <div style="margin-top: 32px; text-align: center;">
        <a href="${baseUrl}/orders/my" style="display: inline-block; padding: 16px 32px; background: linear-gradient(135deg,#7c3aed,#6366f1); color: white; text-decoration: none; border-radius: 14px; font-weight: 800; font-size: 14px; box-shadow: 0 10px 20px rgba(124,58,237,.3);">
          🌟 Rate Your Order & Products
        </a>
      </div>
    `;
    const finalHtml = html.replace(/<\/div>\s*$/, rateButtonHtml + '</div>');
    if (to) await sendEmail({ to, subject: `Order delivered - ${process.env.COMPANY_NAME || "Click2Kart"}`, html: finalHtml });
    sendToCustomerId(order.customer?.id, {
      title: "Order delivered 📦",
      body: `Order #${String(order._id).slice(-6).toUpperCase()} has been delivered. Tap to rate your order.`,
      category: "orders",
      data: { route: `/orders/confirmation/${order._id}`, orderId: String(order._id) }
    }).catch(() => {});
  } catch {}
  const fresh = await Order.findById(order._id);
  res.json({ success: true, order: fresh });
});

// Admin: Download official Delhivery shipping label PDF
router.get("/:id/delhivery/label", async (req, res) => {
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
    if (!["admin", "staff"].includes(payload.role)) {
      return res.status(403).json({ error: "forbidden" });
    }

    if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ error: "invalid_id" });
    const order = await Order.findById(req.params.id).lean();
    if (!order) return res.status(404).json({ error: "not_found" });
    const waybill = order.shipping?.waybill;
    if (!waybill) return res.status(400).json({ error: "no_waybill", message: "No Delhivery waybill exists for this order." });

    const labelRes = await generateDelhiveryPackingSlip(waybill);
    if (labelRes.format === "pdf" && labelRes.pdfBuffer) {
      res.setHeader("Content-Type", "application/pdf");
      res.setHeader("Content-Disposition", `inline; filename="label-${waybill}.pdf"`);
      return res.send(labelRes.pdfBuffer);
    }
    return res.json(labelRes.data || labelRes);
  } catch (err) {
    res.status(500).json({ error: "label_failed", message: err.message });
  }
});

// Admin: Sync live Delhivery tracking for a single order
router.post("/:id/delhivery/sync", auth, requirePermission("orders"), async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ error: "invalid_id" });
  try {
    const order = await Order.findById(req.params.id);
    if (!order) return res.status(404).json({ error: "not_found" });
    const syncRes = await syncSingleOrderDelhiveryStatus(order);
    const fresh = await Order.findById(order._id);
    res.json({ success: true, ...syncRes, order: fresh });
  } catch (err) {
    res.status(400).json({ error: "sync_failed", message: err.message });
  }
});

// Admin: Manual trigger Delhivery Standard (B2C) shipment
router.post("/:id/delhivery/standard-shipment", auth, requireRole("admin"), async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ error: "invalid_id" });
  const order = await Order.findById(req.params.id);
  if (!order) return res.status(404).json({ error: "not_found" });
  
  try {
    const result = await tryCreateDelhiveryShipment(order, { throwOnError: true });
    return res.json({ success: true, data: result });
  } catch (err) {
    res.status(400).json({ error: err.message || "shipment_creation_failed" });
  }
});

// Admin: Switch Delivery Channel (DELHIVERY <-> LOCAL_DELIVERY)
router.patch("/:id/delivery-channel", auth, requireRole("admin"), async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ error: "invalid_id" });
  const { deliveryChannel, reason } = req.body || {};

  if (!["DELHIVERY", "LOCAL_DELIVERY"].includes(deliveryChannel)) {
    return res.status(400).json({ error: "invalid_delivery_channel", message: "Channel must be DELHIVERY or LOCAL_DELIVERY" });
  }
  if (!reason || !String(reason).trim()) {
    return res.status(400).json({ error: "reason_required", message: "Audit reason is required to change delivery channel" });
  }

  const order = await Order.findById(req.params.id);
  if (!order) return res.status(404).json({ error: "not_found" });

  // Irreversible check:
  if (order.status === "DELIVERED" || order.status === "CANCELLED" || order.status === "RETURNED") {
    return res.status(400).json({
      error: "irreversible_state",
      message: `Cannot change delivery channel for order with status ${order.status}`
    });
  }
  if (order.shipping?.waybill && order.status === "SHIPPED") {
    return res.status(400).json({
      error: "already_shipped",
      message: "Cannot change delivery channel after parcel is shipped with Delhivery"
    });
  }

  const prevChannel = order.deliveryChannel || "DELHIVERY";
  if (prevChannel === deliveryChannel) {
    return res.json({ success: true, order, message: "Delivery channel is already set to this value" });
  }

  order.deliveryChannel = deliveryChannel;

  if (deliveryChannel === "LOCAL_DELIVERY") {
    order.localDelivery = order.localDelivery || {
      status: "PENDING",
      assignedPerson: "",
      contactPhone: "",
      trackingNumber: "",
      notes: ""
    };
    // Clear un-dispatched Delhivery waybill
    if (order.shipping?.waybill && order.status !== "SHIPPED") {
      order.shipping.waybill = "";
      order.shipping.status = "";
      order.shipping.trackingUrl = "";
    }
  } else if (deliveryChannel === "DELHIVERY") {
    if (order.status === "CONFIRMED") {
      try {
        await tryCreateDelhiveryShipment(order);
      } catch (err) {
        console.error("Delhivery trigger on channel switch failed:", err);
      }
    }
  }

  await order.save();

  try {
    await AuditLog.create({
      actorId: req.user.id,
      actorRole: req.user.role,
      type: "DELIVERY_CHANNEL_UPDATE",
      entityType: "ORDER",
      entityId: order._id.toString(),
      note: `Delivery channel changed from ${prevChannel} to ${deliveryChannel}. Reason: ${reason.trim()}`,
      before: { deliveryChannel: prevChannel },
      after: { deliveryChannel: order.deliveryChannel }
    });
  } catch (err) {
    console.error("Audit log creation error:", err);
  }

  res.json({ success: true, order });
});

// Admin: Manage Local Delivery details and fulfillment
router.patch("/:id/local-delivery", auth, requireRole("admin"), async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ error: "invalid_id" });
  const { status, assignedPerson, contactPhone, trackingNumber, notes, dispatchedAt, deliveredAt } = req.body || {};

  const order = await Order.findById(req.params.id);
  if (!order) return res.status(404).json({ error: "not_found" });

  if (order.deliveryChannel !== "LOCAL_DELIVERY") {
    return res.status(400).json({
      error: "not_local_delivery",
      message: "This order is not currently assigned to Local Delivery"
    });
  }

  order.localDelivery = order.localDelivery || {};
  const prevLocalStatus = order.localDelivery.status;

  if (status !== undefined) order.localDelivery.status = status;
  if (assignedPerson !== undefined) order.localDelivery.assignedPerson = String(assignedPerson).trim();
  if (contactPhone !== undefined) order.localDelivery.contactPhone = String(contactPhone).trim();
  if (trackingNumber !== undefined) order.localDelivery.trackingNumber = String(trackingNumber).trim();
  if (notes !== undefined) order.localDelivery.notes = String(notes).trim();
  if (dispatchedAt) order.localDelivery.dispatchedAt = new Date(dispatchedAt);
  if (deliveredAt) order.localDelivery.deliveredAt = new Date(deliveredAt);

  // Sync main order status based on local delivery progress
  if (status === "OUT_FOR_DELIVERY" || status === "ASSIGNED") {
    order.status = "OUT_FOR_DELIVERY";
    if (!order.localDelivery.dispatchedAt) order.localDelivery.dispatchedAt = new Date();
  } else if (status === "DELIVERED") {
    order.status = "DELIVERED";
    order.localDelivery.deliveredAt = order.localDelivery.deliveredAt || new Date();
  } else if (status === "CANCELLED") {
    order.status = "CANCELLED";
  }

  await order.save();
  if (status === "DELIVERED" && order.orderSource === "DISTRIBUTOR") {
    try {
      await addStockToDistributorFromOrder(order, { id: req.user?.id, role: req.user?.role || "admin" });
    } catch (distStockErr) {
      console.error("Failed to credit distributor inventory on local deliver:", distStockErr);
    }
  } else if (status === "DELIVERED" && order.orderSource === "RETAILER" && order.fulfillmentType === "DISTRIBUTOR") {
    try {
      await settleDistributorOrderOnDelivery(order);
    } catch (distSettleErr) {
      console.error("Failed to settle distributor wallet/split on local deliver:", distSettleErr);
    }
  }

  try {
    await AuditLog.create({
      actorId: req.user.id,
      actorRole: req.user.role,
      type: "LOCAL_DELIVERY_UPDATE",
      entityType: "ORDER",
      entityId: order._id.toString(),
      note: `Local delivery fulfillment updated to ${order.localDelivery.status}`,
      before: { localDeliveryStatus: prevLocalStatus },
      after: { localDelivery: order.localDelivery, orderStatus: order.status }
    });
  } catch (err) {
    console.error("Audit log error:", err);
  }

  res.json({ success: true, order });
});

// Admin Manual Sync active orders with Delhivery
router.post("/sync-delhivery", auth, requirePermission("orders"), async (req, res) => {
  try {
    const result = await syncActiveDelhiveryOrders();
    res.json({
      success: true,
      message: `Checked ${result.totalActive} active shipments. Updated ${result.updatedCount} order status(es).`,
      ...result
    });
  } catch (err) {
    console.error("POST /sync-delhivery error:", err);
    res.status(500).json({ error: "sync_failed", message: err.message });
  }
});

// Customer Retry / Complete Payment for existing unpaid order
router.post("/:id/retry-payment", auth, requireRole("customer"), async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ error: "invalid_id" });
  try {
    const order = await Order.findById(req.params.id);
    if (!order) return res.status(404).json({ error: "order_not_found" });

    const cust = await Customer.findById(req.user.id);
    const isOwner = (cust.phone && order.customer.phone === cust.phone) || (cust.email && order.customer.email === cust.email);
    if (!isOwner) return res.status(403).json({ error: "unauthorized" });

    if (order.status === "CANCELLED") return res.status(400).json({ error: "order_cancelled", message: "Cannot pay for a cancelled order" });
    if (order.paymentStatus === "PAID") return res.status(400).json({ error: "already_paid", message: "This order is already marked as paid" });

    if (!process.env.RAZORPAY_KEY_ID || !process.env.RAZORPAY_KEY_SECRET) {
      return res.status(500).json({ error: "razorpay_not_configured" });
    }

    const payableTotal = order.paymentMethod === "COD_20" ? (order.totalEstimate * 0.2) : order.totalEstimate;
    const amountPaise = Math.round(payableTotal * 100);

    const rp = await razorpay.orders.create({
      amount: amountPaise,
      currency: "INR",
      receipt: `retry_${order._id.toString().slice(-8)}_${Date.now()}`
    });

    order.razorpayOrderId = rp.id;
    await order.save();

    res.json({
      success: true,
      orderId: order._id,
      razorpayOrderId: rp.id,
      amountPaise: rp.amount,
      keyId: process.env.RAZORPAY_KEY_ID,
      totalEstimate: order.totalEstimate,
      payableAmount: payableTotal
    });
  } catch (err) {
    console.error("POST /:id/retry-payment error:", err);
    res.status(500).json({ error: "payment_initiation_failed", message: err.message });
  }
});

export default router;
