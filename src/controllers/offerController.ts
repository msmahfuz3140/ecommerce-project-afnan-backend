import { Request, Response } from "express";
import { Offer } from "../models/Offer";
import { mockOffers, OfferRecord } from "../data/mockData";
import { isDBConnected, ensureDB } from "../config/db";
import { uploadStringToCloudinary } from "../config/cloudinary";

// GET /api/offers/active (Public)
export const getActiveOffers = async (req: Request, res: Response): Promise<void> => {
  // Banners and the notice ticker are public and change only on admin edits.
  res.set("Cache-Control", "public, max-age=0, s-maxage=60, stale-while-revalidate=300");
  try {
    await ensureDB();

    if (isDBConnected()) {
      // One query instead of two: the same active documents, split in memory.
      const offers = await Offer.find({ active: true }).sort({ createdAt: -1 }).lean();
      const banners = offers.filter((o: any) => !o.isNoticeTicker);
      const notices = offers.filter((o: any) => o.isNoticeTicker);

      if (banners.length > 0 || notices.length > 0) {
        res.json({ success: true, banners, notices });
        return;
      }
    }

    const banners = mockOffers.filter((o) => o.active && !o.isNoticeTicker);
    const notices = mockOffers.filter((o) => o.active && o.isNoticeTicker);
    res.json({ success: true, banners, notices });
  } catch (error: any) {
    const banners = mockOffers.filter((o) => o.active && !o.isNoticeTicker);
    const notices = mockOffers.filter((o) => o.active && o.isNoticeTicker);
    res.json({ success: true, banners, notices });
  }
};

// GET /api/offers (Admin Only)
export const getAllOffers = async (req: Request, res: Response): Promise<void> => {
  try {
    await ensureDB();

    if (isDBConnected()) {
      const offers = await Offer.find().sort({ createdAt: -1 }).lean();
      if (offers.length > 0) {
        res.json({ success: true, offers });
        return;
      }
    }

    res.json({ success: true, offers: mockOffers });
  } catch (error: any) {
    res.json({ success: true, offers: mockOffers });
  }
};

// POST /api/offers (Admin Only)
export const createOffer = async (req: Request, res: Response): Promise<void> => {
  try {
    const {
      title,
      subtitle,
      bannerImage,
      discountPercentage,
      badge,
      link,
      active,
      isNoticeTicker,
      noticeText,
    } = req.body;

    if (!title && !noticeText) {
      res.status(400).json({ success: false, message: "Title or notice text is required" });
      return;
    }

    let finalBannerImage = bannerImage || "";
    if (finalBannerImage) {
      finalBannerImage = await uploadStringToCloudinary(finalBannerImage, "gaxinmart/offers");
    }

    await ensureDB();

    if (isDBConnected()) {
      const offer = new Offer({
        title: title || "Special Offer",
        subtitle: subtitle || "",
        bannerImage: finalBannerImage,
        discountPercentage: Number(discountPercentage) || 0,
        badge: badge || "SPECIAL OFFER",
        link: link || "#",
        active: active !== undefined ? Boolean(active) : true,
        isNoticeTicker: Boolean(isNoticeTicker),
        noticeText: noticeText || "",
      });

      await offer.save();
      mockOffers.unshift({ ...offer.toObject(), _id: offer._id.toString() } as any);
      res.status(201).json({ success: true, message: "অফার সফলভাবে তৈরি হয়েছে", offer });
      return;
    }

    const newOffer: OfferRecord = {
      _id: `offer_${Date.now()}`,
      title: title || "Special Offer",
      subtitle: subtitle || "",
      bannerImage: finalBannerImage,
      discountPercentage: Number(discountPercentage) || 0,
      badge: badge || "SPECIAL OFFER",
      link: link || "#",
      active: active !== undefined ? Boolean(active) : true,
      isNoticeTicker: Boolean(isNoticeTicker),
      noticeText: noticeText || "",
      createdAt: new Date(),
    };
    mockOffers.unshift(newOffer);
    res.status(201).json({ success: true, message: "অফার সফলভাবে তৈরি হয়েছে", offer: newOffer });
  } catch (error: any) {
    res.status(500).json({ success: false, message: error.message || "Failed to create offer" });
  }
};

// PUT /api/offers/:id (Admin Only)
export const updateOffer = async (req: Request, res: Response): Promise<void> => {
  try {
    const id = String(req.params.id);
    const updates = { ...req.body };

    if (updates.bannerImage) {
      updates.bannerImage = await uploadStringToCloudinary(updates.bannerImage, "gaxinmart/offers");
    }

    await ensureDB();

    let updatedMongoOffer = null;
    if (isDBConnected()) {
      updatedMongoOffer = await Offer.findByIdAndUpdate(id, updates, { new: true });
    }

    const idx = mockOffers.findIndex((o) => o._id === id);
    if (idx !== -1) {
      mockOffers[idx] = { ...mockOffers[idx], ...updates };
    }

    if (!updatedMongoOffer && idx === -1) {
      res.status(404).json({ success: false, message: "Offer not found" });
      return;
    }

    res.json({
      success: true,
      message: "Offer updated successfully",
      offer: updatedMongoOffer || (idx !== -1 ? mockOffers[idx] : null),
    });
  } catch (error: any) {
    res.status(500).json({ success: false, message: error.message || "Failed to update offer" });
  }
};

// DELETE /api/offers/:id (Admin Only)
export const deleteOffer = async (req: Request, res: Response): Promise<void> => {
  try {
    const id = String(req.params.id);

    await ensureDB();

    if (isDBConnected()) {
      await Offer.findByIdAndDelete(id);
    }

    const idx = mockOffers.findIndex((o) => o._id === id);
    if (idx !== -1) {
      mockOffers.splice(idx, 1);
    }

    res.json({ success: true, message: "Offer deleted successfully" });
  } catch (error: any) {
    res.status(500).json({ success: false, message: error.message || "Failed to delete offer" });
  }
};
