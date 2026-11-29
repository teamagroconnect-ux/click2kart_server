import axios from "axios";
import Distributor from "../models/Distributor.js";
import DistributorTransaction from "../models/DistributorTransaction.js";
import Order from "../models/Order.js";
import Settings from "../models/Settings.js";

const RZP_BASE_URL = "https://api.razorpay.com";

export function isRazorpayConfigured() {
  const keyId = process.env.RAZORPAY_KEY_ID || "";
  const keySecret = process.env.RAZORPAY_KEY_SECRET || "";
  return (
    Boolean(keyId && keySecret) &&
    !keyId.includes("placeholder") &&
    !keySecret.includes("placeholder")
  );
}

function getRazorpayAuthHeader() {
  const keyId = process.env.RAZORPAY_KEY_ID || "";
  const keySecret = process.env.RAZORPAY_KEY_SECRET || "";
  const token = Buffer.from(`${keyId}:${keySecret}`).toString("base64");
  return `Basic ${token}`;
}

export const razorpayRouteApi = axios.create({
  baseURL: RZP_BASE_URL,
  timeout: 25000
});

razorpayRouteApi.interceptors.request.use((config) => {
  config.headers = config.headers || {};
  config.headers.Authorization = getRazorpayAuthHeader();
  config.headers["Content-Type"] = "application/json";
  return config;
});

function sanitizePhone(phone) {
  const digits = String(phone || "").replace(/\D/g, "");
  if (digits.length >= 10) return digits.slice(-10);
  return "9999999999";
}

function mapBusinessType(type) {
  const map = {
    INDIVIDUAL: "individual",
    PROPRIETORSHIP: "proprietorship",
    PARTNERSHIP: "partnership",
    PRIVATE_LIMITED: "private_limited",
    LLP: "llp"
  };
  return map[type] || "proprietorship";
}

/**
 * Maps Razorpay Route account status to local enum.
 */
export function mapRazorpayAccountStatus(rawStatus) {
  const s = String(rawStatus || "").toLowerCase();
  if (s === "activated") return "ACTIVATED";
  if (s === "needs_clarification") return "NEEDS_CLARIFICATION";
  if (s === "suspended" || s === "rejected") return "FAILED";
  return "PENDING";
}

/**
 * Create/Sync a Distributor as a Razorpay Route Linked Account (/v2/accounts).
 */
export async function syncDistributorRazorpayAccount(distributorOrId) {
  const distributor =
    typeof distributorOrId === "string" || !distributorOrId?.save
      ? await Distributor.findById(distributorOrId?._id || distributorOrId)
      : distributorOrId;

  if (!distributor) throw new Error("Distributor not found");

  if (!isRazorpayConfigured()) {
    return {
      success: false,
      skipped: true,
      error: "Razorpay keys are not configured on the server"
    };
  }

  const bank = distributor.bankAccount || {};
  const missing = [];
  if (!distributor.email) missing.push("Email");
  if (!distributor.phone) missing.push("Phone");
  if (!bank.accountNumber) missing.push("Bank Account Number");
  if (!bank.ifscCode) missing.push("IFSC Code");
  if (!bank.accountHolder && !distributor.name) missing.push("Account Holder Name");
  if (!distributor.panNumber) missing.push("PAN Number");

  if (missing.length > 0) {
    const errMsg = `Missing required details for Razorpay Route: ${missing.join(", ")}`;
    distributor.razorpayLastError = errMsg;
    await distributor.save();
    return { success: false, error: errMsg, status: distributor.razorpayAccountStatus };
  }

  const legalName = (
    distributor.legalBusinessName ||
    distributor.businessName ||
    distributor.name ||
    "Click2Kart Distributor"
  ).slice(0, 100);
  const contactName = (distributor.contactName || distributor.name || legalName).slice(0, 100);
  const phone = sanitizePhone(distributor.phone);

  try {
    let accountId = distributor.razorpayAccountId;

    // Step 1: Create or fetch Linked Account
    if (!accountId) {
      const accountPayload = {
        email: distributor.email,
        phone,
        type: "route",
        reference_id: `C2K_DIST_${distributor._id.toString()}`,
        legal_business_name: legalName,
        business_type: mapBusinessType(distributor.businessType),
        contact_name: contactName,
        profile: {
          category: "ecommerce",
          subcategory: "ecommerce_marketplace",
          addresses: {
            registered: {
              street1: (distributor.address || "Main Market Road").slice(0, 100),
              street2: (distributor.district || distributor.city || "India").slice(0, 100),
              city: (distributor.city || distributor.district || "Bhubaneswar").slice(0, 50),
              state: (distributor.state || "Odisha").slice(0, 50),
              postal_code: String(distributor.pincode || "751001").replace(/\D/g, "").slice(0, 6) || "751001",
              country: "IN"
            }
          }
        },
        legal_info: {
          pan: String(distributor.panNumber).trim().toUpperCase(),
          ...(distributor.gstNumber ? { gst: String(distributor.gstNumber).trim().toUpperCase() } : {})
        }
      };

      const accRes = await razorpayRouteApi.post("/v2/accounts", accountPayload);
      accountId = accRes.data?.id;
      distributor.razorpayAccountId = accountId;
      distributor.razorpayAccountStatus = mapRazorpayAccountStatus(accRes.data?.status);
    } else {
      try {
        const accGet = await razorpayRouteApi.get(`/v2/accounts/${accountId}`);
        distributor.razorpayAccountStatus = mapRazorpayAccountStatus(accGet.data?.status);
      } catch {
        // Ignore transient fetch failure
      }
    }

    // Step 2: Create Stakeholder if not created
    if (accountId && !distributor.razorpayStakeholderId) {
      try {
        const stkPayload = {
          name: contactName,
          email: distributor.email,
          relationship: {
            director: true,
            executive: true
          },
          phone: {
            primary: phone
          },
          kyc: {
            pan: String(distributor.panNumber).trim().toUpperCase()
          },
          addresses: {
            residential: {
              street: (distributor.address || "Main Road").slice(0, 100),
              city: (distributor.city || distributor.district || "Bhubaneswar").slice(0, 50),
              state: (distributor.state || "Odisha").slice(0, 50),
              postal_code: String(distributor.pincode || "751001").replace(/\D/g, "").slice(0, 6) || "751001",
              country: "IN"
            }
          }
        };
        const stkRes = await razorpayRouteApi.post(`/v2/accounts/${accountId}/stakeholders`, stkPayload);
        distributor.razorpayStakeholderId = stkRes.data?.id || distributor.razorpayStakeholderId;
      } catch (stkErr) {
        console.warn("[Razorpay Route] Stakeholder creation warning:", stkErr.response?.data || stkErr.message);
      }
    }

    // Step 3: Request Route product & update bank settlement configuration
    if (accountId) {
      let productId = distributor.razorpayProductId;
      if (!productId) {
        const prodRes = await razorpayRouteApi.post(`/v2/accounts/${accountId}/products`, {
          product_name: "route",
          tnc_accepted: true
        });
        productId = prodRes.data?.id;
        distributor.razorpayProductId = productId;
      }

      if (productId) {
        const settlementPayload = {
          settlements: {
            account_number: String(bank.accountNumber).trim(),
            ifsc_code: String(bank.ifscCode).trim().toUpperCase(),
            beneficiary_name: (bank.accountHolder || distributor.name || legalName).slice(0, 100)
          },
          tnc_accepted: true
        };
        const patchRes = await razorpayRouteApi.patch(
          `/v2/accounts/${accountId}/products/${productId}`,
          settlementPayload
        );
        if (patchRes.data?.activation_status) {
          distributor.razorpayAccountStatus = mapRazorpayAccountStatus(patchRes.data.activation_status);
        }
      }
    }

    distributor.razorpayLastError = "";
    await distributor.save();

    return {
      success: true,
      accountId: distributor.razorpayAccountId,
      status: distributor.razorpayAccountStatus
    };
  } catch (err) {
    const msg =
      err.response?.data?.error?.description ||
      err.response?.data?.error?.reason ||
      err.response?.data?.message ||
      err.message;
    console.error("[Razorpay Route] syncDistributorRazorpayAccount error:", err.response?.data || err.message);
    distributor.razorpayLastError = msg;
    if (!distributor.razorpayAccountId) {
      distributor.razorpayAccountStatus = "FAILED";
    }
    await distributor.save();
    return {
      success: false,
      error: msg,
      status: distributor.razorpayAccountStatus
    };
  }
}

/**
 * Computes Razorpay Route `transfers` array and per-group `splitDetails` for a checkout.
 * Supports Click2Kart's mixed-cart routing: if a cart splits into a Distributor sub-order
 * and an Admin sub-order, ONLY the Distributor sub-order's online paid share gets routed to
 * the Distributor's Razorpay Linked Account; Admin's sub-order stays in Admin's main account.
 */
export function buildDistributorRazorpaySplitPlan({
  distributor,
  distributorOnlineAmount = 0,
  adminOnlineAmount = 0,
  settings = null,
  orderRef = ""
}) {
  const mode = settings?.splitSettlementMode === "INSTANT" ? "INSTANT" : "ON_DELIVERY";
  const feePercent = Math.min(100, Math.max(0, Number(settings?.distributorPlatformFeePercent || 0)));

  const rawDistOnline = Number(Number(distributorOnlineAmount || 0).toFixed(2));
  const rawAdminOnline = Number(Number(adminOnlineAmount || 0).toFixed(2));

  const eligible =
    Boolean(settings?.easySplitEnabled) &&
    isRazorpayConfigured() &&
    Boolean(distributor) &&
    distributor.splitPayoutEnabled !== false &&
    Boolean(distributor.razorpayAccountId) &&
    ["ACTIVATED", "PENDING"].includes(distributor.razorpayAccountStatus) &&
    rawDistOnline >= 1;

  if (!eligible) {
    return {
      transfers: [],
      distributorSplitDetails: {
        enabled: false,
        gateway: "",
        vendorId: "",
        distributorAmount: 0,
        adminAmount: rawDistOnline,
        platformFeeAmount: 0,
        platformFeePercent: 0,
        transferId: "",
        settlementMode: mode,
        status: "NONE",
        error: ""
      }
    };
  }

  const distOnlinePaise = Math.round(rawDistOnline * 100);
  const feePaise = Math.round(distOnlinePaise * (feePercent / 100));
  const transferPaise = Math.max(0, distOnlinePaise - feePaise);

  if (transferPaise < 100) {
    return {
      transfers: [],
      distributorSplitDetails: {
        enabled: false,
        gateway: "",
        vendorId: "",
        distributorAmount: 0,
        adminAmount: rawDistOnline,
        platformFeeAmount: 0,
        platformFeePercent: feePercent,
        transferId: "",
        settlementMode: mode,
        status: "NONE",
        error: "Transfer amount below ₹1 minimum"
      }
    };
  }

  const onHold = mode === "ON_DELIVERY";
  const distributorAmount = Number((transferPaise / 100).toFixed(2));
  const platformFeeAmount = Number((feePaise / 100).toFixed(2));
  const adminAmount = Number((rawAdminOnline + platformFeeAmount).toFixed(2));

  const transfers = [
    {
      account: distributor.razorpayAccountId,
      amount: transferPaise,
      currency: "INR",
      notes: {
        order_ref: String(orderRef || `C2K_${Date.now()}`),
        distributor_id: String(distributor._id),
        settlement_mode: mode
      },
      linked_account_notes: ["order_ref"],
      on_hold: onHold
    }
  ];

  return {
    transfers,
    distributorSplitDetails: {
      enabled: true,
      gateway: "RAZORPAY",
      vendorId: distributor.razorpayAccountId,
      distributorAmount,
      adminAmount,
      platformFeeAmount,
      platformFeePercent: feePercent,
      transferId: "",
      settlementMode: mode,
      status: onHold ? "ON_HOLD" : "PENDING",
      error: ""
    }
  };
}

/**
 * Best-effort fetches transfer ID from Razorpay payment and stores it on order.splitDetails.
 */
export async function attachTransferIdFromPayment(orderDoc) {
  if (
    !orderDoc ||
    !orderDoc.splitDetails?.enabled ||
    orderDoc.splitDetails?.transferId ||
    !orderDoc.razorpayPaymentId ||
    !isRazorpayConfigured()
  ) {
    return orderDoc;
  }

  try {
    const res = await razorpayRouteApi.get(`/v1/payments/${orderDoc.razorpayPaymentId}/transfers`);
    const items = res.data?.items || [];
    const matched =
      items.find((t) => t.recipient === orderDoc.splitDetails.vendorId) || items[0];

    if (matched?.id) {
      orderDoc.splitDetails.transferId = matched.id;
      if (matched.on_hold === false) {
        orderDoc.splitDetails.status = "SETTLED";
        orderDoc.splitDetails.settledAt = new Date();
      }
      await orderDoc.save();
    }
  } catch (err) {
    console.warn("[Razorpay Route] fetch payment transfers failed:", err.response?.data || err.message);
  }
  return orderDoc;
}

/**
 * Releases on_hold on a Razorpay Route transfer when the order is delivered.
 */
export async function releaseRazorpayTransferHold(transferId) {
  if (!transferId || !isRazorpayConfigured()) {
    return { success: false, skipped: true };
  }
  try {
    const res = await razorpayRouteApi.patch(`/v1/transfers/${transferId}`, {
      on_hold: false
    });
    return { success: true, transfer: res.data };
  } catch (err) {
    const msg = err.response?.data?.error?.description || err.message;
    console.error("[Razorpay Route] release transfer hold error:", err.response?.data || msg);
    return { success: false, error: msg };
  }
}

/**
 * Idempotently settles a Distributor's routed Retailer order on DELIVERED / FULFILLED:
 * - If paid via Razorpay Route Easy Split: releases on_hold if needed, credits walletPaid,
 *   marks splitDetails.status = "SETTLED", and logs SPLIT_SETTLEMENT.
 * - Otherwise (CASH, MANUAL, CREDIT, or Easy Split off): credits walletPending with net
 *   earnings and logs EARNING so Admin can settle manually.
 */
export async function settleDistributorOrderOnDelivery(orderOrId) {
  try {
    const order =
      typeof orderOrId === "string" || !orderOrId?.save
        ? await Order.findById(orderOrId?._id || orderOrId)
        : orderOrId;

    if (!order) return { ok: false, reason: "not_found" };
    if (order.orderSource !== "RETAILER" || order.fulfillmentType !== "DISTRIBUTOR" || !order.assignedDistributor) {
      return { ok: false, reason: "not_distributor_routed_order" };
    }
    if (!["DELIVERED", "FULFILLED"].includes(order.status)) {
      return { ok: false, reason: "not_delivered" };
    }

    const existingTx = await DistributorTransaction.findOne({
      order: order._id,
      type: { $in: ["EARNING", "SPLIT_SETTLEMENT"] }
    }).lean();
    if (existingTx) {
      return { ok: true, alreadySettled: true };
    }

    const distributorId = order.assignedDistributor;
    const orderShortId = String(order._id).slice(-6).toUpperCase();

    // Case A: Razorpay Route Easy Split was attached at payment time
    if (
      order.splitDetails?.enabled &&
      Number(order.splitDetails?.distributorAmount || 0) > 0 &&
      ["RAZORPAY", "COD_20"].includes(order.paymentMethod)
    ) {
      if (!order.splitDetails.transferId && order.razorpayPaymentId) {
        await attachTransferIdFromPayment(order);
      }

      if (order.splitDetails.transferId && order.splitDetails.status === "ON_HOLD") {
        const rel = await releaseRazorpayTransferHold(order.splitDetails.transferId);
        if (!rel.success && !rel.skipped) {
          order.splitDetails.error = rel.error || "Failed to release transfer hold";
        }
      }

      const splitAmt = Number(Number(order.splitDetails.distributorAmount).toFixed(2));
      await Distributor.findByIdAndUpdate(distributorId, {
        $inc: { walletPaid: splitAmt }
      });

      await DistributorTransaction.create({
        distributor: distributorId,
        type: "SPLIT_SETTLEMENT",
        gateway: order.splitDetails.gateway || "RAZORPAY",
        amount: splitAmt,
        order: order._id,
        referenceId: order.splitDetails.transferId || order.razorpayPaymentId || "",
        note: `Auto Easy Split (${order.splitDetails.gateway || "RAZORPAY"}) settled on delivery for Order #${orderShortId}`
      });

      order.splitDetails.status = "SETTLED";
      order.splitDetails.settledAt = new Date();
      await order.save();

      // If COD_20, remaining 80% collected on delivery goes into walletPending so Admin reconciles COD collection
      if (order.paymentMethod === "COD_20" && Number(order.codDueAmount || 0) > 0) {
        const feePct = Number(order.splitDetails.platformFeePercent || 0);
        const codNet = Number((Number(order.codDueAmount) * (1 - feePct / 100)).toFixed(2));
        if (codNet > 0) {
          await Distributor.findByIdAndUpdate(distributorId, { $inc: { walletPending: codNet } });
          await DistributorTransaction.create({
            distributor: distributorId,
            type: "EARNING",
            amount: codNet,
            order: order._id,
            note: `COD 80% balance collected on delivery for Order #${orderShortId}`
          });
        }
      }

      return { ok: true, mode: "SPLIT_SETTLEMENT", amount: splitAmt };
    }

    // Case B: Non-Easy-Split order (CASH / MANUAL / CREDIT / COD_20 / Razorpay without Easy Split)
    // Credit payable amount to Distributor's walletPending for Admin payout
    const settings = await Settings.getDefaultSettings();
    const feePercent = Math.min(100, Math.max(0, Number(settings?.distributorPlatformFeePercent || 0)));
    const grossPayable = Number(order.totalEstimate || 0);
    const netEarning = Number((grossPayable * (1 - feePercent / 100)).toFixed(2));

    if (netEarning <= 0) {
      return { ok: true, mode: "ZERO", amount: 0 };
    }

    await Distributor.findByIdAndUpdate(distributorId, {
      $inc: { walletPending: netEarning }
    });

    await DistributorTransaction.create({
      distributor: distributorId,
      type: "EARNING",
      amount: netEarning,
      order: order._id,
      note: `Routed Order #${orderShortId} delivered (${order.paymentMethod}${feePercent > 0 ? `, after ${feePercent}% fee` : ""})`
    });

    return { ok: true, mode: "EARNING", amount: netEarning };
  } catch (err) {
    console.error("[settleDistributorOrderOnDelivery] Error:", err);
    return { ok: false, error: err.message };
  }
}

/**
 * Reverses Distributor wallet pending balance if a credited order is later cancelled/returned.
 */
export async function reverseDistributorWalletOnCancel(orderDoc) {
  if (!orderDoc || orderDoc.orderSource !== "RETAILER" || orderDoc.fulfillmentType !== "DISTRIBUTOR") {
    return;
  }
  try {
    const earningTxs = await DistributorTransaction.find({
      order: orderDoc._id,
      type: "EARNING"
    });
    for (const tx of earningTxs) {
      if (tx.amount > 0) {
        await Distributor.findByIdAndUpdate(tx.distributor, { $inc: { walletPending: -tx.amount } });
        await Distributor.updateOne(
          { _id: tx.distributor, walletPending: { $lt: 0 } },
          { $set: { walletPending: 0 } }
        );
        await DistributorTransaction.create({
          distributor: tx.distributor,
          type: "DEDUCTION",
          amount: tx.amount,
          order: orderDoc._id,
          note: `Reversal for ${orderDoc.status.toLowerCase()} Order #${String(orderDoc._id).slice(-6).toUpperCase()}`
        });
      }
    }

    if (orderDoc.splitDetails?.enabled && orderDoc.splitDetails.status !== "REVERSED") {
      orderDoc.splitDetails.status = "REVERSED";
      await orderDoc.save();
    }
  } catch (err) {
    console.error("[reverseDistributorWalletOnCancel] Error:", err);
  }
}
