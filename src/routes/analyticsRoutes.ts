import { Router } from "express";
import { getProfitLossAnalytics } from "../controllers/analyticsController";
import {
  trackPixelEvent,
  getPixelAnalytics,
} from "../controllers/pixelAnalyticsController";
import { requireAdmin } from "../middleware/authMiddleware";

const router = Router();

// Admin-only route for Profit & Loss analytics
router.get("/profit-loss", requireAdmin, getProfitLossAnalytics);

// Public tracking beacon used by the storefront (Meta Pixel companion data)
router.post("/pixel/events", trackPixelEvent);

// Admin-only Meta Pixel performance dashboard
router.get("/pixel", requireAdmin, getPixelAnalytics);

export default router;
