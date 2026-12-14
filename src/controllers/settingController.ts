import { Request, Response } from "express";
import { Setting, IPixelSettings } from "../models/Setting";
import { isDBConnected, ensureDB } from "../config/db";

// The Pixel ID supplied for GAXIN MART. Used until an admin changes it.
export const DEFAULT_PIXEL_ID = (process.env.META_PIXEL_ID || "1689586256235575").trim();

// In-memory fallback
let memoryDeliverySettings = {
  dhaka: 70,
  nearDhaka: 100,
  outsideDhaka: 130,
  fastDelivery: 140,
};

// Parse a delivery charge, preserving an explicit 0 and falling back for invalid values.
const toDeliveryCharge = (value: unknown, fallback: number): number => {
  if (value === undefined || value === null || value === "") return fallback;
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(0, parsed);
};

// In-memory fallback for Meta Pixel configuration (used when MongoDB is offline)
let memoryPixelSettings: IPixelSettings = {
  pixelId: DEFAULT_PIXEL_ID,
  enabled: true,
  updatedAt: new Date().toISOString(),
};

/**
 * Resolve the current Pixel settings from MongoDB (if available) or memory.
 * Exported so the analytics controller can report tracking status.
 */
export const resolvePixelSettings = async (): Promise<Required<IPixelSettings>> => {
  try {
    await ensureDB();
    if (isDBConnected()) {
      const setting = await Setting.findOne({ key: "general_settings" }).lean();
      const stored = (setting as any)?.pixelSettings;
      if (stored && typeof stored.pixelId === "string") {
        return {
          pixelId: stored.pixelId.trim(),
          enabled: Boolean(stored.enabled),
          updatedAt: stored.updatedAt || (setting as any)?.updatedAt || new Date().toISOString(),
        };
      }
    }
  } catch {
    // fall back to the in-memory value
  }

  return {
    pixelId: memoryPixelSettings.pixelId,
    enabled: memoryPixelSettings.enabled,
    updatedAt: memoryPixelSettings.updatedAt || new Date().toISOString(),
  };
};

// GET /api/settings/delivery (Public)
export const getDeliverySettings = async (req: Request, res: Response): Promise<void> => {
  // Public, non-personal, changes only when an admin saves new charges.
  res.set("Cache-Control", "public, max-age=0, s-maxage=60, stale-while-revalidate=300");
  try {
    await ensureDB();

    if (isDBConnected()) {
      let setting = await Setting.findOne({ key: "general_settings" });
      if (!setting) {
        setting = await Setting.create({
          key: "general_settings",
          deliverySettings: memoryDeliverySettings,
        });
      }

      if (setting && setting.deliverySettings) {
        res.json({
          success: true,
          deliverySettings: {
            dhaka: toDeliveryCharge(setting.deliverySettings.dhaka, 70),
            nearDhaka: toDeliveryCharge(setting.deliverySettings.nearDhaka, 100),
            outsideDhaka: toDeliveryCharge(setting.deliverySettings.outsideDhaka, 130),
            fastDelivery: toDeliveryCharge(setting.deliverySettings.fastDelivery, 140),
          },
        });
        return;
      }
    }

    res.json({
      success: true,
      deliverySettings: memoryDeliverySettings,
    });
  } catch (error: any) {
    console.error("Error fetching delivery settings:", error);
    res.json({
      success: true,
      deliverySettings: memoryDeliverySettings,
    });
  }
};

// PUT /api/settings/delivery (Admin Only)
export const updateDeliverySettings = async (req: Request, res: Response): Promise<void> => {
  try {
    const { dhaka, nearDhaka, outsideDhaka, fastDelivery } = req.body;

    const parsedDhaka = toDeliveryCharge(dhaka, 70);
    const parsedNearDhaka = toDeliveryCharge(nearDhaka, 100);
    const parsedOutsideDhaka = toDeliveryCharge(outsideDhaka, 130);
    const parsedFastDelivery = toDeliveryCharge(fastDelivery, 140);

    memoryDeliverySettings = {
      dhaka: parsedDhaka,
      nearDhaka: parsedNearDhaka,
      outsideDhaka: parsedOutsideDhaka,
      fastDelivery: parsedFastDelivery,
    };

    await ensureDB();

    if (isDBConnected()) {
      const updated = await Setting.findOneAndUpdate(
        { key: "general_settings" },
        {
          $set: {
            deliverySettings: memoryDeliverySettings,
          },
        },
        { upsert: true, new: true }
      );

      res.json({
        success: true,
        message: "ডেলিভারি চার্জ সফলভাবে আপডেট করা হয়েছে",
        deliverySettings: {
          dhaka: toDeliveryCharge(updated.deliverySettings?.dhaka, memoryDeliverySettings.dhaka),
          nearDhaka: toDeliveryCharge(updated.deliverySettings?.nearDhaka, memoryDeliverySettings.nearDhaka),
          outsideDhaka: toDeliveryCharge(updated.deliverySettings?.outsideDhaka, memoryDeliverySettings.outsideDhaka),
          fastDelivery: toDeliveryCharge(updated.deliverySettings?.fastDelivery, memoryDeliverySettings.fastDelivery),
        },
      });
      return;
    }

    res.json({
      success: true,
      message: "ডেলিভারি চার্জ সফলভাবে আপডেট করা হয়েছে",
      deliverySettings: memoryDeliverySettings,
    });
  } catch (error: any) {
    console.error("Error updating delivery settings:", error);
    res.status(500).json({
      success: false,
      message: error.message || "Failed to update delivery settings",
    });
  }
};

// GET /api/settings/pixel (Public - the Pixel ID is public by design)
export const getPixelSettings = async (_req: Request, res: Response): Promise<void> => {
  try {
    const settings = await resolvePixelSettings();
    res.setHeader("Cache-Control", "public, max-age=30, stale-while-revalidate=120");
    res.json({
      success: true,
      pixelSettings: {
        pixelId: settings.pixelId,
        enabled: settings.enabled,
        updatedAt: settings.updatedAt,
      },
    });
  } catch (error: any) {
    console.error("Error fetching pixel settings:", error);
    res.json({
      success: true,
      pixelSettings: {
        pixelId: DEFAULT_PIXEL_ID,
        enabled: true,
        updatedAt: new Date().toISOString(),
      },
    });
  }
};

// PUT /api/settings/pixel (Admin Only)
export const updatePixelSettings = async (req: Request, res: Response): Promise<void> => {
  try {
    const pixelId = String(req.body?.pixelId || "")
      .replace(/\s+/g, "")
      .trim();
    const enabled = Boolean(req.body?.enabled);

    if (pixelId && !/^\d{5,25}$/.test(pixelId)) {
      res.status(400).json({
        success: false,
        message: "সঠিক Meta Pixel ID দিন (শুধুমাত্র সংখ্যা, সাধারণত ১৫-১৬ ডিজিট)।",
      });
      return;
    }

    if (enabled && !pixelId) {
      res.status(400).json({
        success: false,
        message: "Pixel চালু (Enable) করতে একটি বৈধ Meta Pixel ID প্রদান করুন।",
      });
      return;
    }

    const updatedSettings: IPixelSettings = {
      pixelId,
      enabled,
      updatedAt: new Date().toISOString(),
    };
    memoryPixelSettings = updatedSettings;

    await ensureDB();

    if (isDBConnected()) {
      const updated = await Setting.findOneAndUpdate(
        { key: "general_settings" },
        {
          $set: {
            pixelSettings: {
              pixelId,
              enabled,
              updatedAt: new Date(),
            },
          },
        },
        { upsert: true, new: true }
      );

      res.json({
        success: true,
        message: enabled
          ? "Meta Pixel সফলভাবে সেভ ও সক্রিয় করা হয়েছে!"
          : "Meta Pixel সেটিংস সংরক্ষণ করা হয়েছে (নিষ্ক্রিয় অবস্থায়)।",
        pixelSettings: {
          pixelId: updated.pixelSettings.pixelId,
          enabled: updated.pixelSettings.enabled,
          updatedAt: updated.pixelSettings.updatedAt,
        },
      });
      return;
    }

    res.json({
      success: true,
      message: enabled
        ? "Meta Pixel সফলভাবে সেভ ও সক্রিয় করা হয়েছে!"
        : "Meta Pixel সেটিংস সংরক্ষণ করা হয়েছে (নিষ্ক্রিয় অবস্থায়)।",
      pixelSettings: updatedSettings,
    });
  } catch (error: any) {
    console.error("Error updating pixel settings:", error);
    res.status(500).json({
      success: false,
      message: error.message || "Failed to update pixel settings",
    });
  }
};
