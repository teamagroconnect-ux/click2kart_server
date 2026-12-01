import express from "express";
import { auth, requireRole } from "../middleware/auth.js";
import Product from "../models/Product.js";
import Customer from "../models/Customer.js";
import { sendLowStockEmail } from "../lib/notifications.js";
import { sendToCustomer, isPushEnabled } from "../lib/push.js";

const router = express.Router();

router.post("/low-stock-email", auth, requireRole("admin"), async (req, res) => {
  const threshold = Number(req.body?.threshold ?? process.env.LOW_STOCK_THRESHOLD ?? 5);
  const t = Number.isFinite(threshold) && threshold >= 0 ? threshold : 5;
  const items = await Product.find({ isActive: true, stock: { $lte: t } }).sort({ stock: 1 });
  if (items.length === 0) return res.json({ sent: false, items: 0 });
  const result = await sendLowStockEmail(items, t);
  res.json({ ...result, items: items.length, threshold: t });
});

/**
 * Whether FCM push sending is currently configured on the server.
 */
router.get("/push-status", auth, requireRole("admin"), async (req, res) => {
  res.json({ enabled: await isPushEnabled() });
});

/**
 * Send a custom push notification.
 * Body: { title, body, route?, customerId? }
 *  - With customerId  -> send only to that retailer (quick test / targeted).
 *  - Without customerId -> broadcast to every retailer that has a registered device.
 */
router.post("/send", auth, requireRole("admin"), async (req, res) => {
  try {
    const { title, body, route, customerId } = req.body || {};
    if (!title || !body) {
      return res.status(400).json({ error: "title_and_body_required" });
    }

    const payload = { title: String(title), body: String(body), data: route ? { route: String(route) } : {} };

    if (customerId) {
      const customer = await Customer.findById(customerId);
      if (!customer) return res.status(404).json({ error: "customer_not_found" });
      const result = await sendToCustomer(customer, payload);
      return res.json({ success: true, targeted: 1, ...result, enabled: await isPushEnabled() });
    }

    const customers = await Customer.find({ "fcmTokens.0": { $exists: true } }).select("fcmTokens");
    let sent = 0;
    let failed = 0;
    for (const c of customers) {
      const r = await sendToCustomer(c, payload);
      sent += r.sent || 0;
      failed += r.failed || 0;
    }

    res.json({
      success: true,
      broadcast: customers.length,
      sent,
      failed,
      enabled: await isPushEnabled()
    });
  } catch (err) {
    console.error("POST /api/notifications/send error:", err);
    res.status(500).json({ error: "send_failed", message: err.message });
  }
});

export default router;
