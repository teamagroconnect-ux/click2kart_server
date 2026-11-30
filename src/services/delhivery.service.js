import fetch from "node-fetch";
import axios from "axios";
import Settings from "../models/Settings.js";
import Customer from "../models/Customer.js";
import Product from "../models/Product.js";
import Distributor from "../models/Distributor.js";

const _sanitize = (s) => String(s || "").trim().replace(/^['"`]+|['"`]+$/g, "").replace(/\/+$/, "");
const base = () => _sanitize(process.env.DELHIVERY_BASE_URL || "https://track.delhivery.com");
const token = () => String(process.env.DELHIVERY_API_TOKEN || process.env.DELHIVERY_TOKEN || "");
const authHeader = () => ({ Authorization: `Token ${token()}` });

export const checkServiceability = async (pincode) => {
  const b = base();
  if (!b) throw new Error("delhivery_not_configured");
  const url = `${b}/c/api/pin-codes/json/?filter_codes=${encodeURIComponent(pincode)}`;
  const res = await fetch(url, { headers: authHeader() });
  const data = await res.json();
  const hasCodes = Array.isArray(data) ? data.length > 0 : Array.isArray(data?.delivery_codes) ? data.delivery_codes.length > 0 : !!data;
  return {
    pincode,
    delivery_available: hasCodes,
    cod_available: hasCodes
  };
};

export const getDims = () => ({
  weight: Number(process.env.DELHIVERY_PACKAGE_WEIGHT || 1),
  length: Number(process.env.DELHIVERY_PACKAGE_LENGTH || 10),
  breadth: Number(process.env.DELHIVERY_PACKAGE_WIDTH || 10),
  height: Number(process.env.DELHIVERY_PACKAGE_HEIGHT || 10)
});

/**
 * Registers a client warehouse (pickup location) with Delhivery.
 * Best-effort; safe to call repeatedly if already registered.
 */
export const createDelhiveryWarehouse = async (pickupLocation) => {
  const b = base();
  const tkn = token();
  if (!b || !tkn) return { skipped: true, reason: "delhivery_not_configured" };

  try {
    const cleanPin = String(pickupLocation.pincode || pickupLocation.pin || "").replace(/\D/g, "").slice(0, 6);
    const cleanPhone = String(pickupLocation.phone || "").replace(/\D/g, "").slice(-10) || "9999999999";
    const addStr = String(pickupLocation.address || pickupLocation.add || pickupLocation.line1 || "").trim();
    const locName = String(pickupLocation.name || "").trim();

    if (!locName || !cleanPin || !addStr) {
      return { skipped: true, reason: "incomplete_warehouse_address" };
    }

    const payload = {
      name: locName,
      pin: cleanPin,
      phone: cleanPhone,
      address: addStr,
      city: String(pickupLocation.city || "").trim(),
      state: String(pickupLocation.state || "").trim(),
      country: "India",
      return_address: addStr,
      return_pin: cleanPin
    };

    const res = await fetch(`${b}/api/backend/clientwarehouse/create/`, {
      method: "POST",
      headers: {
        ...authHeader(),
        "Content-Type": "application/json"
      },
      body: JSON.stringify(payload)
    });

    const text = await res.text();
    try {
      return JSON.parse(text);
    } catch {
      return { raw: text };
    }
  } catch (err) {
    console.warn("[Delhivery] createDelhiveryWarehouse warning:", err?.message || err);
    return { error: err?.message || "warehouse_register_failed" };
  }
};

/**
 * Resolves the effective warehouse/pickup location details for an Order.
 * Uses the assigned Distributor's pickup/warehouse location for DISTRIBUTOR-fulfilled
 * retailer orders, and Admin Settings for Admin orders / Distributor POs.
 */
export async function resolveOrderPickupDetails(order, settingsInput = null) {
  const settings = settingsInput || (await Settings.getDefaultSettings());

  if (
    order?.orderSource === "RETAILER" &&
    order?.fulfillmentType === "DISTRIBUTOR" &&
    order?.assignedDistributor
  ) {
    const distId = order.assignedDistributor?._id || order.assignedDistributor;
    const dist = await Distributor.findById(distId).lean();
    if (dist) {
      const hasPickupAddr = Boolean(dist.pickupAddress?.line1 && dist.pickupAddress?.pincode);
      const line1 = hasPickupAddr ? dist.pickupAddress.line1 : (dist.address || settings.pickupLine1 || "");
      const line2 = hasPickupAddr ? (dist.pickupAddress.line2 || "") : "";
      const city = (hasPickupAddr ? dist.pickupAddress.city : dist.city) || settings.pickupCity || "";
      const state = (hasPickupAddr ? dist.pickupAddress.state : dist.state) || settings.pickupState || "";
      const pincode = (hasPickupAddr ? dist.pickupAddress.pincode : dist.pincode) || settings.pickupPincode || "";
      const phone = dist.pickupPhone || dist.phone || settings.pickupPhone || "";
      const displayName = dist.pickupName || dist.businessName || dist.name || "Distributor Warehouse";

      const fallbackWarehouseCode = `C2K_${displayName}_${pincode || String(dist._id).slice(-4)}`
        .toUpperCase()
        .replace(/[^A-Z0-9_]/g, "_")
        .slice(0, 48);

      const locationName =
        String(dist.delhiveryPickupLocation || order.pickupLocationName || "").trim() ||
        fallbackWarehouseCode;

      return {
        isDistributorPickup: true,
        distributor: dist,
        locationName,
        pickupAddress: { line1, line2, city, state, pincode, country: "India" },
        phone,
        sellerGst: dist.gstNumber || settings.companyGst || ""
      };
    }
  }

  return {
    isDistributorPickup: false,
    distributor: null,
    locationName: String(settings.pickupName || process.env.DELHIVERY_PICKUP_LOCATION || "").trim(),
    pickupAddress: {
      line1: settings.pickupLine1 || "",
      line2: settings.pickupLine2 || "",
      city: settings.pickupCity || "",
      state: settings.pickupState || "",
      pincode: settings.pickupPincode || "",
      country: settings.pickupCountry || "India"
    },
    phone: settings.pickupPhone || "",
    sellerGst: settings.companyGst || ""
  };
}

/**
 * Creates Delhivery shipment for an order if deliveryChannel is DELHIVERY.
 */
export const tryCreateDelhiveryShipment = async (order, { throwOnError = false } = {}) => {
  try {
    // DO NOT send LOCAL_DELIVERY orders to Delhivery
    if (order.deliveryChannel === "LOCAL_DELIVERY") {
      console.log(`Order #${order._id} is LOCAL_DELIVERY. Skipping Delhivery shipment creation.`);
      if (throwOnError) throw new Error("Order is configured for Local Delivery");
      return null;
    }

    const tkn = token();
    const bs = base();
    if (!tkn || !bs) throw new Error("Delhivery is not configured on the server");

    const settings = await Settings.getDefaultSettings();
    const pickup = await resolveOrderPickupDetails(order, settings);

    if (!pickup.locationName) {
      throw new Error("Delhivery pickup warehouse location is missing. Configure Pickup Location first.");
    }

    // Best-effort register Distributor warehouse on Delhivery before creating shipment
    if (pickup.isDistributorPickup && pickup.pickupAddress?.line1 && pickup.pickupAddress?.pincode) {
      await createDelhiveryWarehouse({
        name: pickup.locationName,
        address: `${pickup.pickupAddress.line1} ${pickup.pickupAddress.line2 || ""}`.trim(),
        city: pickup.pickupAddress.city,
        state: pickup.pickupAddress.state,
        pincode: pickup.pickupAddress.pincode,
        phone: pickup.phone
      });
    }

    // Address extraction: Priority 1: order.shippingAddress, Priority 2: Customer.kyc
    let addr = order.shippingAddress || {};
    if (!addr.pincode || !addr.line1) {
      const cust = await Customer.findOne({ phone: order.customer.phone });
      if (cust && cust.kyc) {
        addr = {
          line1: cust.kyc.addressLine1 || cust.address || "",
          line2: cust.kyc.addressLine2 || "",
          city: cust.kyc.city || "",
          state: cust.kyc.state || "",
          pincode: cust.kyc.pincode || ""
        };
      }
    }

    if (!addr.pincode) throw new Error("Customer pincode is missing");
    if (!addr.line1) throw new Error("Customer address is missing");

    const isPrepaid =
      order.paymentMethod === "RAZORPAY" ||
      order.paymentMethod === "MANUAL" ||
      order.paymentMethod === "CREDIT";
    const paymentMode = isPrepaid ? "Prepaid" : "COD";
    const codAmount = paymentMode === "COD" ? Math.round(order.codDueAmount || 0) : 0;

    const productIds = (order.items || []).map((it) => it.product);
    const products = await Product.find({ _id: { $in: productIds } });

    let totalWeightGrams = 0;
    let totalQuantity = 0;
    (order.items || []).forEach((it) => {
      const p = products.find((prod) => prod._id.toString() === it.product.toString());
      let itemWeight = 0;
      if (p) {
        if (it.variantSku) {
          const variant = p.variants?.find((v) => v.sku === it.variantSku);
          itemWeight = variant?.weight || p.weight || 0;
        } else {
          itemWeight = p.weight || 0;
        }
      }
      totalWeightGrams += itemWeight * it.quantity;
      totalQuantity += it.quantity;
    });

    const weightKg = totalWeightGrams > 0 ? totalWeightGrams / 1000 : 0.5;
    const dims = getDims();
    const cleanPhone = String(order.customer.phone || "").replace(/\D/g, "").slice(-10);

    const cleanDesc = (order.items || [])
      .map((i) => i.name)
      .join(", ")
      .replace(/[^\x00-\x7F]/g, " ")
      .replace(/["']/g, "")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 50);

    const shipment = {
      name: String(order.customer.name),
      add: String(addr.line1),
      address2: String(addr.line2 || ""),
      city: String(addr.city),
      state: String(addr.state),
      country: "India",
      phone: String(cleanPhone),
      pin: String(addr.pincode),
      order: String(order._id.toString()),
      payment_mode: paymentMode,
      products_desc: cleanDesc,
      cod_amount: Number(codAmount),
      total_amount: Number(Math.round(order.totalEstimate || 0)),
      quantity: Number(totalQuantity),
      weight: Number(weightKg),
      length: Number(dims.length || 10),
      breadth: Number(dims.breadth || 10),
      height: Number(dims.height || 10)
    };

    const finalPayload = {
      pickup_location: {
        name: pickup.locationName,
        add: pickup.pickupAddress.line1 || "",
        address2: pickup.pickupAddress.line2 || "",
        city: pickup.pickupAddress.city || "",
        state: pickup.pickupAddress.state || "",
        pin: pickup.pickupAddress.pincode || "",
        country: pickup.pickupAddress.country || "India",
        phone: pickup.phone || ""
      },
      shipments: [shipment]
    };

    const bodyStr = "format=json&data=" + encodeURIComponent(JSON.stringify(finalPayload));
    const { data } = await axios.post(`${bs}/api/cmu/create.json`, bodyStr, {
      headers: {
        Authorization: `Token ${tkn}`,
        "Content-Type": "application/x-www-form-urlencoded"
      }
    });

    const pkg = data?.packages?.[0] || data?.shipment_data?.[0];
    const wbFinal = pkg?.waybill || data?.waybill;
    const success = (data?.success === true || data?.status === "Success") && !!wbFinal;

    if (success && wbFinal) {
      order.shipping = {
        provider: "DELHIVERY",
        waybill: String(wbFinal),
        status: pkg?.status?.status || pkg?.status || "CREATED",
        trackingUrl: `https://www.delhivery.com/track/package/${wbFinal}`
      };
      order.shippingAddress = addr;
      order.pickupAddress = pickup.pickupAddress;
      order.pickupLocationName = pickup.locationName;
      order.sellerGst = pickup.sellerGst;
      order.status = "SHIPPED";
      await order.save();
      return order;
    }

    const pkgError =
      pkg?.remarks?.[0] ||
      pkg?.error ||
      (Array.isArray(pkg?.remarks) ? pkg.remarks.join(", ") : "");
    const errorMsg = pkgError || data?.message || data?.error || "Delhivery API validation failed";
    if (throwOnError) {
      const errObj = new Error(errorMsg);
      errObj.details = data;
      throw errObj;
    }
    return null;
  } catch (err) {
    console.error("Delhivery shipment error:", err?.response?.data || err?.message || err);
    if (throwOnError) {
      const detailedMsg = err?.response?.data ? JSON.stringify(err.response.data) : err.message;
      const e = new Error(detailedMsg || err.message);
      e.statusCode = 400;
      throw e;
    }
    return null;
  }
};

/**
 * Generates / downloads an official Delhivery shipping label PDF buffer for a waybill.
 */
export const generateDelhiveryPackingSlip = async (waybill) => {
  const b = base();
  const tkn = token();
  if (!b || !tkn) throw new Error("Delhivery is not configured");
  if (!waybill) throw new Error("Waybill is required");

  const tryFetchLabel = async (withPdfParam = true) => {
    const url = `${b}/api/p/packing_slip?wbns=${encodeURIComponent(waybill)}${withPdfParam ? "&pdf=true" : ""}`;
    return axios.get(url, {
      headers: { ...authHeader() },
      responseType: "arraybuffer",
      validateStatus: () => true
    });
  };

  let res = await tryFetchLabel(true);
  if (res.status >= 400) {
    res = await tryFetchLabel(false);
  }
  if (res.status >= 400) {
    throw new Error(`Delhivery label API responded ${res.status}`);
  }

  const contentType = String(res.headers["content-type"] || "");
  const rawBuffer = Buffer.from(res.data);

  if (contentType.includes("pdf") || rawBuffer.slice(0, 5).toString() === "%PDF-") {
    return { format: "pdf", pdfBuffer: rawBuffer };
  }

  try {
    const json = JSON.parse(rawBuffer.toString("utf8"));
    const pkg = json.packages?.[0] || json.package || {};
    const remotePdfUrl =
      json.pdf_download_link ||
      json.pdfUrl ||
      json.pdf_url ||
      json.label_url ||
      pkg.pdf_download_link ||
      pkg.pdf_url ||
      pkg.label_url;

    if (remotePdfUrl && typeof remotePdfUrl === "string" && remotePdfUrl.startsWith("http")) {
      const pdfRes = await axios.get(remotePdfUrl, { responseType: "arraybuffer" });
      return { format: "pdf", pdfBuffer: Buffer.from(pdfRes.data) };
    }
    return { format: "json", data: json };
  } catch {
    return { format: "pdf", pdfBuffer: rawBuffer };
  }
};

/**
 * Queries live tracking for a single order by its Delhivery waybill and updates DB + Easy Split on delivery.
 */
export const syncSingleOrderDelhiveryStatus = async (order) => {
  const b = base();
  const tkn = token();
  if (!b || !tkn) throw new Error("Delhivery not configured");

  const waybill = String(order?.shipping?.waybill || "").trim();
  if (!waybill) throw new Error("No Delhivery waybill found for this order");

  const resp = await fetch(`${b}/api/v1/packages/json/?waybill=${encodeURIComponent(waybill)}`, {
    headers: authHeader()
  });
  const data = await resp.json();
  const shipment = data?.ShipmentData?.[0]?.Shipment || data?.packages?.[0] || data;
  const rawStatus = String(
    shipment?.Status?.Status || shipment?.status?.status || shipment?.status || ""
  )
    .trim()
    .toUpperCase();

  if (!rawStatus) {
    return { hasChanged: false, courierStatus: "UNKNOWN", orderStatus: order.status };
  }

  let targetStatus = null;
  let targetShippingStatus = null;

  if (rawStatus.includes("DELIVERED")) {
    targetStatus = "DELIVERED";
    targetShippingStatus = "DELIVERED";
  } else if (rawStatus.includes("OUT FOR DELIVERY") || rawStatus.includes("OUT_FOR_DELIVERY")) {
    targetStatus = "OUT_FOR_DELIVERY";
    targetShippingStatus = "OUT_FOR_DELIVERY";
  } else if (
    rawStatus.includes("IN TRANSIT") ||
    rawStatus.includes("INTRANSIT") ||
    rawStatus.includes("DISPATCH") ||
    rawStatus.includes("SHIPPED")
  ) {
    targetStatus = "SHIPPED";
    targetShippingStatus = "IN_TRANSIT";
  } else if (rawStatus.includes("RTO") || rawStatus.includes("RETURN")) {
    targetStatus = "RETURNED";
    targetShippingStatus = "RTO";
  } else if (rawStatus.includes("CANCEL")) {
    targetStatus = "CANCELLED";
    targetShippingStatus = "CANCELLED";
  }

  let hasChanged = false;
  if (targetStatus && (order.status !== targetStatus || order.shipping?.status !== targetShippingStatus)) {
    order.status = targetStatus;
    order.shipping = order.shipping || {};
    order.shipping.status = targetShippingStatus;
    if (!order.shipping.trackingUrl) {
      order.shipping.trackingUrl = `https://www.delhivery.com/track/package/${waybill}`;
    }
    await order.save();
    hasChanged = true;

    if (order.orderSource === "DISTRIBUTOR" && targetStatus === "DELIVERED") {
      try {
        const { addStockToDistributorFromOrder } = await import("./distributorInventory.service.js");
        await addStockToDistributorFromOrder(order, { id: "DELHIVERY_SYNC", role: "system" });
      } catch {}
    } else if (
      order.orderSource === "RETAILER" &&
      order.fulfillmentType === "DISTRIBUTOR" &&
      targetStatus === "DELIVERED"
    ) {
      try {
        const { settleDistributorOrderOnDelivery } = await import("./razorpayRoute.service.js");
        await settleDistributorOrderOnDelivery(order);
      } catch {}
    }
  }

  return {
    hasChanged,
    courierStatus: rawStatus,
    orderStatus: order.status,
    shippingStatus: order.shipping?.status || rawStatus
  };
};
