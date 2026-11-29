import express from "express";
import crypto from "crypto";
import Order from "../models/Order.js";
import Distributor from "../models/Distributor.js";
import { confirmOrderPayment } from "../services/orderPayment.service.js";
import { processSuccessfulRepayment } from "../services/credit.service.js";
import { mapRazorpayAccountStatus } from "../services/razorpayRoute.service.js";

const router = express.Router();

router.post("/razorpay", async (req, res) => {
  const signature = req.headers["x-razorpay-signature"];
  const secret = process.env.RAZORPAY_WEBHOOK_SECRET;
  if (!secret) {
    console.warn("RAZORPAY_WEBHOOK_SECRET is not configured");
    return res.status(500).json({ error: "missing_webhook_secret" });
  }

  // Use rawBody captured before JSON parsing, or body buffer
  const rawBuffer = req.rawBody || (Buffer.isBuffer(req.body) ? req.body : Buffer.from(JSON.stringify(req.body)));

  const expected = crypto
    .createHmac("sha256", secret)
    .update(rawBuffer)
    .digest("hex");

  if (expected !== signature) {
    console.error("Razorpay webhook signature mismatch");
    return res.status(400).json({ error: "invalid_signature" });
  }

  try {
    const payload = typeof req.body === "object" && !Buffer.isBuffer(req.body)
      ? req.body
      : JSON.parse(rawBuffer.toString("utf8"));

    const event = payload?.event;
    console.log(`[Razorpay Webhook] Received event: ${event}`);

    if (event === "order.paid" || event === "payment.captured") {
      const razorpayOrderId = payload?.payload?.payment?.entity?.order_id || payload?.payload?.order?.entity?.id;
      const paymentId = payload?.payload?.payment?.entity?.id;

      if (razorpayOrderId) {
        // 1. Check & confirm standard Order
        try {
          await confirmOrderPayment({
            razorpayOrderId,
            paymentId,
            source: "WEBHOOK"
          });
        } catch (err) {
          console.error("[Razorpay Webhook] Error confirming order:", err);
        }

        // 2. Check & process Credit Repayment
        try {
          await processSuccessfulRepayment({
            razorpayOrderId,
            paymentId,
            source: "WEBHOOK"
          });
        } catch (err) {
          // May not be a credit repayment; ignore not_found error
        }
      }
    }

    // 3. Razorpay Route Transfer settled / processed / failed
    if (event === "transfer.processed" || event === "transfer.settled" || event === "transfer.failed") {
      const transfer = payload?.payload?.transfer?.entity;
      if (transfer?.id) {
        const order = await Order.findOne({
          $or: [
            { "splitDetails.transferId": transfer.id },
            { razorpayPaymentId: transfer.source, "splitDetails.enabled": true }
          ]
        });
        if (order && order.splitDetails?.enabled) {
          order.splitDetails.transferId = transfer.id;
          if (event === "transfer.failed") {
            order.splitDetails.status = "FAILED";
            order.splitDetails.error = transfer.error?.description || "Transfer failed";
          } else {
            order.splitDetails.status = "SETTLED";
            order.splitDetails.settledAt = new Date();
          }
          await order.save();
        }
      }
    }

    // 4. Razorpay Route Linked Account status sync
    if (event.startsWith("account.")) {
      const acc = payload?.payload?.account?.entity;
      if (acc?.id) {
        const distributor = await Distributor.findOne({ razorpayAccountId: acc.id });
        if (distributor) {
          if (event === "account.activated") {
            distributor.razorpayAccountStatus = "ACTIVATED";
            distributor.razorpayLastError = "";
          } else if (event === "account.needs_clarification") {
            distributor.razorpayAccountStatus = "NEEDS_CLARIFICATION";
          } else if (event === "account.suspended" || event === "account.rejected") {
            distributor.razorpayAccountStatus = "FAILED";
          } else if (acc.status) {
            distributor.razorpayAccountStatus = mapRazorpayAccountStatus(acc.status);
          }
          await distributor.save();
        }
      }
    }
  } catch (err) {
    console.error("[Razorpay Webhook] Error processing payload:", err);
    return res.status(400).json({ error: "invalid_payload" });
  }

  res.json({ received: true });
});

export default router;
