import { Router } from "express";
import {
  getDeliverySettings,
  updateDeliverySettings,
  getPixelSettings,
  updatePixelSettings,
} from "../controllers/settingController";
import { requireAdmin } from "../middleware/authMiddleware";

const router = Router();

// Public: Fetch delivery settings for checkout / modal
router.get("/delivery", getDeliverySettings);

// Admin: Update delivery settings from admin settings panel
router.put("/delivery", requireAdmin, updateDeliverySettings);

// Public: Storefront needs the Pixel ID to initialise tracking
router.get("/pixel", getPixelSettings);

// Admin: Enable/disable Pixel and change the Pixel ID
router.put("/pixel", requireAdmin, updatePixelSettings);

export default router;
