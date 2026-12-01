import express from "express";
import Offer from "../models/Offer.js";
import Admin from "../models/Admin.js";
import { auth, requireRole } from "../middleware/auth.js";
import { broadcastToAllCustomers } from "../lib/push.js";

const router = express.Router();

router.get("/", async (req, res) => {
  const query = { isActive: true };
  if (req.query.activeOnly === "true") {
    query.startDate = { $lte: new Date() };
    query.endDate = { $gte: new Date() };
  }
  const items = await Offer.find(query).populate("products", "name price images mrp").sort({ createdAt: -1 });
  res.json(items);
});

router.post("/", auth, requireRole("admin"), async (req, res) => {
  try {
    const doc = await Offer.create(req.body);

    // Notify every active retailer about the new live offer. Fire-and-forget.
    if (doc.isActive && (!doc.endDate || new Date(doc.endDate) >= new Date())) {
      const suffix = doc.discountPercent ? ` — up to ${doc.discountPercent}% off!` : "";
      broadcastToAllCustomers({
        title: "New Offer 🎉",
        body: `${doc.title}${suffix} Tap to explore.`,
        category: "offers",
        data: { route: `/offer/${doc._id}` }
      }).catch(() => {});
    }

    res.status(201).json(doc);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

router.put("/:id", auth, requireRole("admin"), async (req, res) => {
  try {
    const doc = await Offer.findByIdAndUpdate(req.params.id, req.body, { new: true });
    res.json(doc);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

router.delete("/:id", auth, requireRole("admin"), async (req, res) => {
  // Verify deletion password
  const { password } = req.body;
  if (!password) {
    return res.status(400).json({ error: "Deletion password required" });
  }
  const admin = await Admin.findById(req.user.id);
  if (!admin) return res.status(404).json({ error: "Admin not found" });
  const isValid = await admin.compareDeletionPassword(password);
  if (!isValid) {
    return res.status(401).json({ error: "Invalid deletion password" });
  }
  
  await Offer.findByIdAndDelete(req.params.id);
  res.json({ success: true });
});

export default router;
