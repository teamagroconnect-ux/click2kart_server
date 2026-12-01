import fs from "fs";
import path from "path";
import Customer from "../models/Customer.js";

// Firebase Cloud Messaging sender.
// This module is intentionally defensive: if Firebase credentials are not
// configured OR the firebase-admin package is not installed, every function
// resolves to a safe no-op instead of throwing. This keeps the server running
// (login, orders, etc.) even before FCM is fully set up.
//
// To enable real push notifications:
//   1) npm install firebase-admin   (inside /server)
//   2) Provide a Firebase service-account credential via ONE of:
//        - env FIREBASE_SERVICE_ACCOUNT        (raw JSON or base64-encoded JSON)
//        - env FIREBASE_SERVICE_ACCOUNT_PATH   (path to the .json file)
//        - file  ./firebase-service-account.json  (default location)
//   3) On the app side, add android/app/google-services.json and set
//      VITE_ENABLE_PUSH=true, then rebuild.

let initPromise = null;
let messaging = null;

const loadServiceAccount = () => {
  const raw = process.env.FIREBASE_SERVICE_ACCOUNT;
  if (raw && raw.trim()) {
    try {
      const json = raw.trim().startsWith("{") ? raw : Buffer.from(raw, "base64").toString("utf8");
      return JSON.parse(json);
    } catch (err) {
      console.warn("[push] Could not parse FIREBASE_SERVICE_ACCOUNT:", err.message);
    }
  }

  const filePath =
    process.env.FIREBASE_SERVICE_ACCOUNT_PATH || path.join(process.cwd(), "firebase-service-account.json");
  try {
    if (fs.existsSync(filePath)) {
      return JSON.parse(fs.readFileSync(filePath, "utf8"));
    }
  } catch (err) {
    console.warn("[push] Could not read service account file:", err.message);
  }

  return null;
};

const init = () => {
  if (initPromise) return initPromise;

  initPromise = (async () => {
    const serviceAccount = loadServiceAccount();
    if (!serviceAccount) {
      console.warn("[push] Firebase service account not configured — push notifications disabled.");
      return null;
    }

    try {
      const mod = await import("firebase-admin");
      const admin = mod.default || mod;
      if (!admin.apps || admin.apps.length === 0) {
        admin.initializeApp({ credential: admin.credential.cert(serviceAccount) });
      }
      messaging = admin.messaging();
      console.log("[push] Firebase Admin initialized — push notifications enabled.");
      return messaging;
    } catch (err) {
      console.warn("[push] firebase-admin unavailable — push notifications disabled:", err.message);
      return null;
    }
  })();

  return initPromise;
};

export const isPushEnabled = async () => Boolean(await init());

// Maps a notification category to the Customer.notificationPrefs field that
// controls it. A payload without a category is always delivered (critical
// account/service messages). Prefs are opt-out: only an explicit `false` blocks.
const CATEGORY_FIELD = {
  orders: "orderUpdates",
  credit: "creditAlerts",
  offers: "offersPromos"
};

const allowsCategory = (customer, category) => {
  if (!category) return true;
  const field = CATEGORY_FIELD[category];
  if (!field) return true;
  return customer?.notificationPrefs?.[field] !== false;
};

/**
 * Send a push notification to a list of FCM device tokens.
 * Returns { sent, failed, skipped } and never throws.
 */
export const sendToTokens = async (tokens, { title, body, data } = {}) => {
  const list = (Array.isArray(tokens) ? tokens : []).filter(Boolean);
  if (list.length === 0) return { sent: 0, failed: 0, skipped: true };

  const msg = await init();
  if (!msg) return { sent: 0, failed: 0, skipped: true };

  try {
    const result = await msg.sendEachForMulticast({
      tokens: list,
      notification: { title: title || "Click2Kart", body: body || "" },
      data: Object.fromEntries(
        Object.entries(data || {}).map(([k, v]) => [k, v == null ? "" : String(v)])
      ),
      android: {
        priority: "high",
        notification: { channelId: "default", sound: "default" }
      },
      apns: { payload: { aps: { sound: "default" } } }
    });
    return { sent: result.successCount || 0, failed: result.failureCount || 0, skipped: false };
  } catch (err) {
    console.warn("[push] sendEachForMulticast failed:", err.message);
    return { sent: 0, failed: list.length, skipped: false, error: err.message };
  }
};

/**
 * Send a push notification to a Customer document (uses its saved fcmTokens).
 * Respects the customer's notificationPrefs for the given payload.category.
 */
export const sendToCustomer = async (customer, payload = {}) => {
  if (!allowsCategory(customer, payload.category)) return { sent: 0, failed: 0, skipped: true };
  const tokens = (customer?.fcmTokens || []).map((t) => (typeof t === "string" ? t : t?.token)).filter(Boolean);
  return sendToTokens(tokens, payload);
};

/**
 * Send a push to a customer by id. Cheap no-op when push is not configured
 * (skips the DB lookup entirely), so it is safe to call fire-and-forget from
 * any route: `sendToCustomerId(custId, payload).catch(() => {})`.
 */
export const sendToCustomerId = async (customerId, payload) => {
  if (!customerId) return { sent: 0, failed: 0, skipped: true };
  if (!(await init())) return { sent: 0, failed: 0, skipped: true };
  try {
    const customer = await Customer.findById(customerId).select("fcmTokens notificationPrefs");
    return await sendToCustomer(customer, payload);
  } catch {
    return { sent: 0, failed: 0, skipped: true };
  }
};

/**
 * Broadcast a push notification to EVERY retailer that has a registered device.
 * Tokens are de-duplicated and sent in chunks of 500 (FCM multicast limit).
 * Cheap no-op when push is not configured. Never throws — safe to call
 * fire-and-forget from any route: `broadcastToAllCustomers(p).catch(() => {})`.
 */
export const broadcastToAllCustomers = async ({ title, body, data, category } = {}) => {
  if (!(await init())) return { sent: 0, failed: 0, skipped: true };
  try {
    const customers = await Customer.find({ "fcmTokens.0": { $exists: true } }).select("fcmTokens notificationPrefs");
    const tokens = new Set();
    for (const c of customers) {
      if (!allowsCategory(c, category)) continue;
      for (const t of c.fcmTokens || []) {
        const tk = typeof t === "string" ? t : t?.token;
        if (tk) tokens.add(tk);
      }
    }
    const list = [...tokens];
    let sent = 0;
    let failed = 0;
    for (let i = 0; i < list.length; i += 500) {
      const r = await sendToTokens(list.slice(i, i + 500), { title, body, data });
      sent += r.sent || 0;
      failed += r.failed || 0;
    }
    return { sent, failed, tokens: list.length, skipped: false };
  } catch (err) {
    console.warn("[push] broadcast failed:", err.message);
    return { sent: 0, failed: 0, skipped: false, error: err.message };
  }
};

export default { isPushEnabled, sendToTokens, sendToCustomer, sendToCustomerId, broadcastToAllCustomers };
