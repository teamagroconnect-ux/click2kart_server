import Distributor from "../models/Distributor.js";
import DistributorInventory from "../models/DistributorInventory.js";
import DistributorStockTxn from "../models/DistributorStockTxn.js";
import Order from "../models/Order.js";
import AuditLog from "../models/AuditLog.js";

/**
 * Resolves the effective unit distributor price for a product/variant.
 * Falls back to retailer price if distributorPrice is not explicitly set.
 */
export function getUnitDistributorPrice(product, variant = null) {
  if (variant && variant.distributorPrice != null && Number.isFinite(Number(variant.distributorPrice))) {
    return Number(variant.distributorPrice);
  }
  if (product && product.distributorPrice != null && Number.isFinite(Number(product.distributorPrice))) {
    return Number(product.distributorPrice);
  }
  if (variant && variant.price != null && Number.isFinite(Number(variant.price))) {
    return Number(variant.price);
  }
  return Number(product?.price || 0);
}

/**
 * Splits a retailer's requested cart items between their linked active Distributor's inventory
 * and Admin's master inventory.
 * Items with sufficient stock in the linked Distributor's inventory route to Distributor;
 * all other items route directly to Admin.
 */
export async function splitRetailerItemsByDistributor(customer, items, products) {
  if (!customer?.distributorId) {
    return { distributor: null, distributorItems: [], adminItems: [...items] };
  }

  const distributor = await Distributor.findOne({
    _id: customer.distributorId,
    isActive: true,
    isVerified: true
  }).lean();

  if (!distributor) {
    return { distributor: null, distributorItems: [], adminItems: [...items] };
  }

  const productIds = products.map((p) => p._id);
  const invDocs = await DistributorInventory.find({
    distributor: distributor._id,
    product: { $in: productIds },
    stock: { $gt: 0 }
  }).lean();

  const availableMap = new Map();
  for (const inv of invDocs) {
    const key = `${String(inv.product)}_${String(inv.variantSku || "")}`;
    availableMap.set(key, Number(inv.stock || 0));
  }

  const distributorItems = [];
  const adminItems = [];

  for (const it of items) {
    const qty = Number(it.quantity || 0);
    const key = `${String(it.productId)}_${String(it.variantSku || "")}`;
    const distStock = availableMap.get(key) || 0;
    if (qty > 0 && distStock >= qty) {
      availableMap.set(key, distStock - qty);
      distributorItems.push(it);
    } else {
      adminItems.push(it);
    }
  }

  return { distributor, distributorItems, adminItems };
}

/**
 * Computes distributor cost and margin for items in a retailer order routed to a distributor.
 */
export function computeDistributorFinancials(products, totalsItems, finalPayableTotal) {
  let distributorCostTotal = 0;
  for (const it of totalsItems) {
    const p = products.find((x) => String(x._id) === String(it.product));
    if (!p) continue;
    const v = it.variantSku
      ? (p.variants || []).find((vx) => String(vx.sku) === String(it.variantSku))
      : null;
    const unitDistPrice = getUnitDistributorPrice(p, v);
    distributorCostTotal += unitDistPrice * Number(it.quantity || 0);
  }
  distributorCostTotal = Number(distributorCostTotal.toFixed(2));
  const retailerTotal = Number(Number(finalPayableTotal || 0).toFixed(2));
  const distributorMargin = Number((retailerTotal - distributorCostTotal).toFixed(2));
  return { retailerTotal, distributorCostTotal, distributorMargin };
}

/**
 * Credits purchased stock into a Distributor's read-only inventory when Admin marks
 * the Distributor's purchase order as DELIVERED or FULFILLED.
 * Uses an atomic guard on `order.distributorStockAdded` so it is strictly idempotent.
 */
export async function addStockToDistributorFromOrder(orderDoc, actor = {}) {
  if (!orderDoc || orderDoc.orderSource !== "DISTRIBUTOR") {
    return { success: false, reason: "not_distributor_purchase_order" };
  }
  if (!["DELIVERED", "FULFILLED"].includes(orderDoc.status)) {
    return { success: false, reason: "order_not_delivered" };
  }
  const distributorId = orderDoc.distributorBuyer?.id;
  if (!distributorId) {
    return { success: false, reason: "missing_distributor_buyer" };
  }

  const claimed = await Order.findOneAndUpdate(
    { _id: orderDoc._id, distributorStockAdded: { $ne: true } },
    { $set: { distributorStockAdded: true } },
    { new: true }
  );
  if (!claimed) {
    return { success: true, alreadyAdded: true };
  }

  const orderShortId = String(orderDoc._id).slice(-6).toUpperCase();

  for (const item of orderDoc.items || []) {
    const qty = Number(item.quantity || 0);
    if (qty <= 0) continue;
    const productId = item.product || item.productId;
    const sku = item.variantSku ? String(item.variantSku) : "";

    const existing = await DistributorInventory.findOne({
      distributor: distributorId,
      product: productId,
      variantSku: sku
    });
    const before = existing ? Number(existing.stock || 0) : 0;

    const updated = await DistributorInventory.findOneAndUpdate(
      { distributor: distributorId, product: productId, variantSku: sku },
      {
        $inc: { stock: qty, totalPurchased: qty },
        $set: { lastRestockedAt: new Date() }
      },
      { upsert: true, new: true, setDefaultsOnInsert: true }
    );

    const after = Number(updated?.stock ?? before + qty);

    try {
      await DistributorStockTxn.create({
        distributor: distributorId,
        product: productId,
        variantSku: sku,
        type: "PURCHASED",
        quantity: qty,
        before,
        after,
        refType: "PURCHASE_ORDER",
        refId: String(orderDoc._id),
        note: `Purchased from Admin (Order #${orderShortId})`
      });
    } catch (txnErr) {
      console.error("Failed to create DistributorStockTxn (PURCHASED):", txnErr);
    }

    try {
      await AuditLog.create({
        actorId: actor.id || String(distributorId),
        actorRole: actor.role || "admin",
        type: "DISTRIBUTOR_STOCK_IN",
        entityType: "DISTRIBUTOR_INVENTORY",
        entityId: `${distributorId}_${productId}_${sku}`,
        note: `Distributor Inventory +${qty} from Purchase Order #${orderShortId}`,
        before: { stock: before },
        after: { stock: after }
      });
    } catch {}
  }

  orderDoc.distributorStockAdded = true;
  return { success: true };
}

/**
 * Deducts Distributor inventory when a Retailer order is routed to that Distributor.
 * Rolls back any partial deductions if a subsequent item lacks sufficient stock.
 */
export async function deductDistributorInventoryForOrder(order, actor = {}) {
  if (!order || !Array.isArray(order.items) || order.items.length === 0) {
    return { success: false, error: "no_items" };
  }
  if (order.stockDeducted) {
    return { success: true, alreadyDeducted: true };
  }
  const distributorId = order.assignedDistributor;
  if (!distributorId) {
    return { success: false, error: "missing_assigned_distributor" };
  }

  const orderShortId = String(order._id).slice(-6).toUpperCase();
  const customerName = order.customer?.name || "Retailer";
  const deductedSteps = [];

  try {
    for (const item of order.items) {
      const qty = Number(item.quantity || 0);
      if (qty <= 0) continue;
      const productId = item.product || item.productId;
      const sku = item.variantSku ? String(item.variantSku) : "";

      const updated = await DistributorInventory.findOneAndUpdate(
        {
          distributor: distributorId,
          product: productId,
          variantSku: sku,
          stock: { $gte: qty }
        },
        { $inc: { stock: -qty, totalSold: qty } },
        { new: true }
      );

      if (!updated) {
        throw new Error(`insufficient_distributor_stock:${item.name || productId}`);
      }

      const after = Number(updated.stock || 0);
      const before = after + qty;
      deductedSteps.push({ productId, sku, qty, before, after });
    }
  } catch (err) {
    // Roll back any already deducted items
    for (const step of deductedSteps) {
      await DistributorInventory.updateOne(
        { distributor: distributorId, product: step.productId, variantSku: step.sku },
        { $inc: { stock: step.qty, totalSold: -step.qty } }
      );
    }
    throw err;
  }

  for (const step of deductedSteps) {
    try {
      await DistributorStockTxn.create({
        distributor: distributorId,
        product: step.productId,
        variantSku: step.sku,
        type: "SOLD",
        quantity: step.qty,
        before: step.before,
        after: step.after,
        refType: "ORDER",
        refId: String(order._id),
        note: `Retailer Order #${orderShortId} (${customerName})`
      });
    } catch (txnErr) {
      console.error("Failed to create DistributorStockTxn (SOLD):", txnErr);
    }

    try {
      await AuditLog.create({
        actorId: actor.id || String(order.customer?.id || ""),
        actorRole: actor.role || "customer",
        type: "DISTRIBUTOR_STOCK_OUT",
        entityType: "DISTRIBUTOR_INVENTORY",
        entityId: `${distributorId}_${step.productId}_${step.sku}`,
        note: `Distributor Stock DEDUCT -${step.qty} for Order #${orderShortId}`,
        before: { stock: step.before },
        after: { stock: step.after }
      });
    } catch {}
  }

  order.stockDeducted = true;
  await order.save();
  return { success: true };
}

/**
 * Restores Distributor inventory when a Distributor-routed Retailer order is cancelled.
 */
export async function restoreDistributorInventoryForOrder(order, actor = {}, reason = "") {
  if (!order || !Array.isArray(order.items) || order.items.length === 0) {
    return { success: false, error: "no_items" };
  }
  if (order.stockRestored) {
    return { success: true, alreadyRestored: true };
  }
  const distributorId = order.assignedDistributor;
  if (!distributorId) {
    return { success: false, error: "missing_assigned_distributor" };
  }

  const orderShortId = String(order._id).slice(-6).toUpperCase();
  const cancelNote = reason || order.cancellation?.reason || "Order Cancellation";

  for (const item of order.items) {
    const qty = Number(item.quantity || 0);
    if (qty <= 0) continue;
    const productId = item.product || item.productId;
    const sku = item.variantSku ? String(item.variantSku) : "";

    const existing = await DistributorInventory.findOne({
      distributor: distributorId,
      product: productId,
      variantSku: sku
    });
    const before = existing ? Number(existing.stock || 0) : 0;

    const updated = await DistributorInventory.findOneAndUpdate(
      { distributor: distributorId, product: productId, variantSku: sku },
      {
        $inc: { stock: qty, totalSold: existing && existing.totalSold >= qty ? -qty : 0 }
      },
      { upsert: true, new: true, setDefaultsOnInsert: true }
    );
    const after = Number(updated?.stock ?? before + qty);

    try {
      await DistributorStockTxn.create({
        distributor: distributorId,
        product: productId,
        variantSku: sku,
        type: "RESTOCKED",
        quantity: qty,
        before,
        after,
        refType: "ORDER",
        refId: String(order._id),
        note: `Order #${orderShortId} Cancelled - Restored (${cancelNote})`
      });
    } catch (txnErr) {
      console.error("Failed to create DistributorStockTxn (RESTOCKED):", txnErr);
    }

    try {
      await AuditLog.create({
        actorId: actor.id || "",
        actorRole: actor.role || "system",
        type: "DISTRIBUTOR_STOCK_RESTORE",
        entityType: "DISTRIBUTOR_INVENTORY",
        entityId: `${distributorId}_${productId}_${sku}`,
        note: `Distributor Stock RESTORE +${qty} for Cancelled Order #${orderShortId}. Reason: ${cancelNote}`,
        before: { stock: before },
        after: { stock: after }
      });
    } catch {}
  }

  order.stockRestored = true;
  await order.save();
  return { success: true };
}
