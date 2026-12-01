import express from "express";
import cors from "cors";
import morgan from "morgan";
import dotenv from "dotenv";
import { connectIfConfigured } from "./lib/db.js";
import { connectRedis } from "./lib/redis.js";
import { warmCache } from "./lib/cacheWarmer.js";
import { startBirthdayScheduler } from "./lib/birthdayScheduler.js";
import { startOrderSyncScheduler } from "./lib/orderSyncScheduler.js";
import { startInterestAccrualScheduler } from "./lib/interestAccrualScheduler.js";
import { isPushEnabled } from "./lib/push.js";
import http from "http";
import { initSocket } from "./lib/socket.js";
import Admin from "./models/Admin.js";
import productRoutes from "./routes/productRoutes.js";
import authRoutes from "./routes/authRoutes.js";
import categoryRoutes from "./routes/categoryRoutes.js";
import billRoutes from "./routes/billRoutes.js";
import orderRoutes from "./routes/orderRoutes.js";
import couponRoutes from "./routes/couponRoutes.js";
import notificationRoutes from "./routes/notificationRoutes.js";
import adminRoutes from "./routes/adminRoutes.js";
import distributorRoutes from "./routes/distributorRoutes.js";
import publicRoutes from "./routes/publicRoutes.js";
import uploadRoutes from "./routes/uploadRoutes.js";
import distributorAccountRoutes from "./routes/distributorAccountRoutes.js";
import cartRoutes from "./routes/cartRoutes.js";
import userRoutes from "./routes/userRoutes.js";
import webhookRoutes from "./routes/webhookRoutes.js";
import shippingRoutes from "./routes/shippingRoutes.js";
import sitemapRoutes from "./routes/sitemapRoutes.js";
import recommendationRoutes from "./routes/recommendationRoutes.js";
import inventoryRoutes from "./routes/inventoryRoutes.js";
import storeRoutes from "./routes/storeRoutes.js";
import paymentRoutes from "./routes/paymentRoutes.js";
import offerRoutes from "./routes/offerRoutes.js";
import brandRoutes from "./routes/brandRoutes.js";
import subCategoryRoutes from "./routes/subCategoryRoutes.js";
import supportTicketRoutes from "./routes/supportTicketRoutes.js";
import creditRoutes from "./routes/creditRoutes.js";

dotenv.config();

const app = express();

app.use(cors());
app.use(
  express.json({
    limit: "50mb",
    verify: (req, res, buf) => {
      req.rawBody = buf;
    }
  })
); // Increase limit for Excel data and capture rawBody for webhooks
app.use(express.urlencoded({ limit: "50mb", extended: true }));
app.use(morgan("dev"));

app.get("/api/health", (req, res) => {
  res.json({ status: "ok", time: new Date().toISOString() });
});

app.use("/api/credit", creditRoutes);

app.use("/api/products", productRoutes);
app.use("/api/auth", authRoutes);
app.use("/api/categories", categoryRoutes);
app.use("/api/bills", billRoutes);
app.use("/api/orders", orderRoutes);
app.use("/api/coupons", couponRoutes);
app.use("/api/notifications", notificationRoutes);
app.use("/api/admin", adminRoutes);
app.use("/api/cart", cartRoutes);
app.use("/api/user", userRoutes);
app.use("/api/public", publicRoutes);
app.use("/api/upload", uploadRoutes);
app.use("/api/uploads", uploadRoutes);
app.use("/api/distributor", distributorRoutes);
app.use("/api/distributors", distributorRoutes);
app.use("/api/distributor-accounts", distributorAccountRoutes);
app.use("/api/webhooks", webhookRoutes);
app.use("/api/shipping", shippingRoutes);
app.use("/", sitemapRoutes);
app.use("/api/recommendations", recommendationRoutes);
app.use("/api/inventory", inventoryRoutes);
app.use("/api/stores", storeRoutes);
app.use("/api/payment", paymentRoutes);
app.use("/api/offers", offerRoutes);
app.use("/api/brands", brandRoutes);
app.use("/api/subcategories", subCategoryRoutes);
app.use("/api/support-tickets", supportTicketRoutes);

const PORT = process.env.PORT || 5000;

const ensureDefaultAdmin = async () => {
  const email = process.env.ADMIN_EMAIL && process.env.ADMIN_EMAIL.toLowerCase().trim();
  const password = process.env.ADMIN_PASSWORD;
  const name = process.env.ADMIN_NAME || "Admin";

  if (!email || !password) return;

  const existing = await Admin.findOne({ email });
  if (existing) return;

  await Admin.create({ name, email, password });
  console.log(`Default admin created with email ${email}`);
};

const start = async () => {
  await connectIfConfigured();
  await connectRedis();

  // Warm cache on start (async to not block server start)
  warmCache().catch(err => console.error("Warming Error:", err));

  // Initialize the FCM push sender on boot. Logs whether push is configured.
  isPushEnabled().catch(() => {});

  await ensureDefaultAdmin();
  startBirthdayScheduler();
  startOrderSyncScheduler();
  startInterestAccrualScheduler();
  const server = http.createServer(app);
  initSocket(server);
  server.listen(PORT, () => {
    console.log(`server running on port ${PORT}`);
  });
};

start();

export default app;
