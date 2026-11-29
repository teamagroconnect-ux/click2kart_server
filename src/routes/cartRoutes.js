import express from "express";
import mongoose from "mongoose";
import { auth, requireRole } from "../middleware/auth.js";
import Cart from "../models/Cart.js";
import Product from "../models/Product.js";

const router = express.Router();

const getPackSize = (product) => Math.max(1, Math.round(Number(product?.packSize || 1)));

const getEffectiveMoq = (product) => getPackSize(product);

const normalizeQty = (qty, product) => {
  const pack = getPackSize(product);
  const moq = getEffectiveMoq(product);
  let n = Math.round(Number(qty) || 0);
  if (n <= 0) return 0;
  if (pack > 1) {
    n = Math.round(n / pack) * pack;
    if (n < pack) n = pack;
  }
  return Math.max(moq, n);
};

const findVariant = (product, variantSku) => {
  if (!variantSku) return null;
  const key = String(variantSku);
  return (product.variants || []).find(
    (v) => String(v.sku || "") === key || String(v._id || "") === key
  ) || null;
};

const getCartQueryForUser = (user) => {
  if (user?.role === "distributor") return { distributor: user.id };
  return { customer: user.id };
};

const serializeCart = async (cart, role = "customer") => {
  if (!cart) return { items: [] };
  const isDist = role === "distributor";
  await cart.populate("items.product", "name price distributorPrice gst images stock variants minOrderQty bulkDiscountQuantity bulkDiscountPriceReduction bulkTiers mrp packSize isActive");
  return {
    items: cart.items.map((it) => {
      if (!it.product) {
        return {
          productId: String(it._id || "unknown"),
          name: "Item No Longer Available",
          quantity: it.quantity,
          price: 0,
          gst: 0,
          stock: 0,
          isActive: false,
          isRemoved: true,
          isAvailable: false
        };
      }
      const prodActive = it.product.isActive !== false;
      const base = {
        productId: it.product._id.toString(),
        quantity: it.quantity,
        bulkDiscountQuantity: isDist ? 0 : (it.product.bulkDiscountQuantity || 0),
        bulkDiscountPriceReduction: isDist ? 0 : (it.product.bulkDiscountPriceReduction || 0),
        bulkTiers: isDist ? [] : (it.product.bulkTiers || []),
        mrp: it.product.mrp || it.product.price,
        packSize: it.product.packSize || 1
      };
      if (it.variantSku) {
        const v = (it.product.variants || []).find(v => v.sku === it.variantSku);
        if (v) {
          const varStock = v.stock ?? 0;
          const varActive = prodActive && v.isActive !== false;
          const effectivePrice = isDist
            ? (v.distributorPrice != null ? Number(v.distributorPrice) : (v.price ?? it.product.distributorPrice ?? it.product.price))
            : (v.price ?? it.product.price);
          return {
            ...base,
            variantSku: it.variantSku,
            name: it.product.name,
            attributes: v.attributes,
            price: effectivePrice,
            gst: it.product.gst || 0,
            stock: varStock,
            sku: v.sku,
            image: (v.images?.[0]?.url || it.product.images?.[0]?.url || ""),
            minOrderQty: getEffectiveMoq(it.product),
            isActive: varActive,
            isAvailable: varActive && varStock > 0
          };
        }
      }
      const pStock = it.product.stock ?? 0;
      const effectivePrice = isDist
        ? (it.product.distributorPrice != null ? Number(it.product.distributorPrice) : it.product.price)
        : it.product.price;
      return {
        ...base,
        name: it.product.name,
        price: effectivePrice,
        gst: it.product.gst || 0,
        stock: pStock,
        image: it.product.images?.[0]?.url || "",
        minOrderQty: getEffectiveMoq(it.product),
        isActive: prodActive,
        isAvailable: prodActive && pStock > 0
      };
    })
  };
};

router.use(auth, requireRole(["customer", "distributor"]));

router.get("/", async (req, res) => {
  const cart = await Cart.findOne(getCartQueryForUser(req.user));
  const payload = await serializeCart(cart, req.user.role);
  res.json(payload);
});

router.post("/add", async (req, res) => {
  const { productId, variantSku, quantity, setAbsolute } = req.body || {};
  const qty = Math.round(Number(quantity || 1));

  if (!mongoose.isValidObjectId(productId) || !Number.isFinite(qty) || qty <= 0) {
    return res.status(400).json({ error: "invalid_payload" });
  }

  const product = await Product.findOne({ _id: productId, isActive: true });
  if (!product) return res.status(404).json({ error: "product_not_found" });

  let variant = null;
  let storedVariantKey = variantSku ? String(variantSku) : undefined;
  if (variantSku) {
    variant = findVariant(product, variantSku);
    if (!variant || variant.isActive === false) {
      return res.status(404).json({ error: "variant_not_found" });
    }
    storedVariantKey = variant.sku ? String(variant.sku) : String(variant._id);
  }

  const effQty = normalizeQty(qty, product);
  const query = getCartQueryForUser(req.user);

  let cart = await Cart.findOne(query);
  if (!cart) {
    cart = await Cart.create({ ...query, items: [] });
  }

  const existing = cart.items.find(
    (it) => it.product.toString() === productId && String(it.variantSku || "") === String(storedVariantKey || "")
  );
  const currentQty = existing ? existing.quantity : 0;
  const available = variant ? (variant.stock || 0) : product.stock;

  const nextQty = setAbsolute ? effQty : currentQty + effQty;
  if (nextQty > available) {
    return res.status(400).json({ error: "insufficient_stock" });
  }

  if (existing) {
    existing.quantity = nextQty;
  } else {
    cart.items.push({ product: product._id, variantSku: storedVariantKey || undefined, quantity: nextQty });
  }

  await cart.save();
  const payload = await serializeCart(cart, req.user.role);
  res.json(payload);
});

router.put("/update", async (req, res) => {
  const { productId, variantSku, quantity } = req.body || {};
  const qty = Math.round(Number(quantity));
  if (!mongoose.isValidObjectId(productId) || !Number.isFinite(qty)) {
    return res.status(400).json({ error: "invalid_payload" });
  }

  const cart = await Cart.findOne(getCartQueryForUser(req.user));
  if (!cart) return res.json({ items: [] });

  const idx = cart.items.findIndex((it) => it.product.toString() === productId && String(it.variantSku || "") === String(variantSku || ""));
  if (idx === -1) return res.json(await serializeCart(cart, req.user.role));

  if (qty <= 0) {
    cart.items.splice(idx, 1);
  } else {
    const product = await Product.findOne({ _id: productId, isActive: true });
    if (!product) return res.status(404).json({ error: "product_not_found" });
    const variant = variantSku ? (product.variants || []).find(v => v.sku === String(variantSku)) : null;
    const available = variant ? (variant.stock || 0) : product.stock;
    const effQty = normalizeQty(qty, product);
    if (effQty > available) return res.status(400).json({ error: "insufficient_stock" });
    cart.items[idx].quantity = effQty;
  }
  await cart.save();
  res.json(await serializeCart(cart, req.user.role));
});

router.delete("/remove", async (req, res) => {
  const { productId, variantSku } = req.body || {};
  if (!mongoose.isValidObjectId(productId)) {
    return res.status(400).json({ error: "invalid_payload" });
  }
  const cart = await Cart.findOne(getCartQueryForUser(req.user));
  if (!cart) return res.json({ items: [] });
  cart.items = cart.items.filter((it) => !(it.product.toString() === productId && String(it.variantSku || "") === String(variantSku || "")));
  await cart.save();
  res.json(await serializeCart(cart, req.user.role));
});

router.delete("/clear", async (req, res) => {
  const cart = await Cart.findOne(getCartQueryForUser(req.user));
  if (cart) {
    cart.items = [];
    await cart.save();
  }
  res.json({ items: [] });
});

export default router;
