/**
 * One-off maintenance script: move inline base64 images out of MongoDB and into
 * Cloudinary, then rewrite the stored fields to plain CDN URLs.
 *
 * Why: every storefront response serialised ~11 MB of base64 into JSON/HTML,
 * which dominated Vercel transfer and page weight. Images themselves do not
 * change visually — they are re-encoded at the same 1200px cap the admin upload
 * path already uses.
 *
 * Safe by design:
 *  - A JSON backup of every original string is written before any DB write.
 *  - Idempotent: rows without `data:image/` values are skipped, so it can be
 *    re-run at any time.
 *  - On upload failure the original string is kept (no data loss).
 *
 * Usage: npx tsx scripts/migrateImages.ts
 */
import dotenv from "dotenv";
dotenv.config();

import mongoose from "mongoose";
import { promises as fs } from "fs";
import path from "path";
import { Product } from "../src/models/Product";
import { Offer } from "../src/models/Offer";
import { isCloudinaryConfigured, uploadStringToCloudinary } from "../src/config/cloudinary";

const CONCURRENCY = 4;
const BACKUP_DIR = path.join(process.cwd(), "backups");

const isDataImage = (value: unknown): value is string =>
  typeof value === "string" && value.startsWith("data:image/");

const chunk = <T,>(items: T[], size: number): T[][] => {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
};

const run = async (): Promise<void> => {
  const uri = process.env.MONGODB_URI;
  if (!uri) throw new Error("MONGODB_URI is not set");
  if (!isCloudinaryConfigured()) throw new Error("Cloudinary credentials are not configured");

  await mongoose.connect(uri);
  console.log("Connected to MongoDB");

  const products: any[] = (await Product.find({}).lean()) as any[];
  const offers: any[] = (await Offer.find({}).lean()) as any[];

  const backup = {
    createdAt: new Date().toISOString(),
    products: products
      .map((p) => ({
        _id: String(p._id),
        name: p.name,
        images: Array.isArray(p.images) ? p.images.filter(isDataImage) : [],
        mainImage: isDataImage(p.mainImage) ? p.mainImage : "",
        galleryImages: Array.isArray(p.galleryImages) ? p.galleryImages.filter(isDataImage) : [],
      }))
      .filter((p) => p.images.length + p.galleryImages.length + (p.mainImage ? 1 : 0) > 0),
    offers: offers
      .map((o) => ({
        _id: String(o._id),
        title: o.title,
        bannerImage: isDataImage(o.bannerImage) ? o.bannerImage : "",
      }))
      .filter((o) => Boolean(o.bannerImage)),
  };

  if (backup.products.length === 0 && backup.offers.length === 0) {
    console.log("Nothing to migrate: no inline base64 images found.");
    await mongoose.disconnect();
    return;
  }

  await fs.mkdir(BACKUP_DIR, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const backupFile = path.join(BACKUP_DIR, `images-backup-${stamp}.json`);
  await fs.writeFile(backupFile, JSON.stringify(backup, null, 2), "utf8");
  console.log(`Backup written: ${backupFile}`);

  // Collect every distinct base64 payload (the same image is often reused across
  // a product's `images`, `mainImage` and `galleryImages`).
  const unique = new Set<string>();
  for (const p of products) {
    for (const img of p.images || []) if (isDataImage(img)) unique.add(img);
    for (const img of p.galleryImages || []) if (isDataImage(img)) unique.add(img);
    if (isDataImage(p.mainImage)) unique.add(p.mainImage);
  }
  for (const o of offers) {
    if (isDataImage(o.bannerImage)) unique.add(o.bannerImage);
  }

  const offerUrls = new Set(
    offers.filter((o) => isDataImage(o.bannerImage)).map((o) => o.bannerImage as string)
  );

  console.log(`Uploading ${unique.size} unique image(s) to Cloudinary...`);

  const uploaded = new Map<string, string>();
  const failures: string[] = [];
  let done = 0;

  for (const batch of chunk(Array.from(unique), CONCURRENCY)) {
    await Promise.all(
      batch.map(async (dataUrl) => {
        const folder = offerUrls.has(dataUrl) ? "gaxinmart/offers" : "gaxinmart/products";
        try {
          const url = await uploadStringToCloudinary(dataUrl, folder);
          if (url === dataUrl) {
            failures.push(dataUrl);
          } else {
            uploaded.set(dataUrl, url);
          }
        } catch (err: any) {
          failures.push(dataUrl);
          console.warn(`Upload failed: ${err?.message || err}`);
        }
        done += 1;
        if (done % 10 === 0 || done === unique.size) {
          console.log(`  ${done}/${unique.size} processed`);
        }
      })
    );
  }

  const replace = (value: unknown): unknown =>
    isDataImage(value) && uploaded.has(value) ? uploaded.get(value) : value;
  const replaceAll = (values: unknown): unknown[] =>
    Array.isArray(values) ? values.map(replace) : [];

  let productsUpdated = 0;
  for (const p of products) {
    const images = replaceAll(p.images);
    const galleryImages = replaceAll(p.galleryImages);
    const mainImage = replace(p.mainImage);
    const changed =
      JSON.stringify(images) !== JSON.stringify(p.images || []) ||
      JSON.stringify(galleryImages) !== JSON.stringify(p.galleryImages || []) ||
      mainImage !== p.mainImage;

    if (changed) {
      await Product.updateOne({ _id: p._id }, { $set: { images, mainImage, galleryImages } });
      productsUpdated += 1;
    }
  }

  let offersUpdated = 0;
  for (const o of offers) {
    const bannerImage = replace(o.bannerImage);
    if (bannerImage !== o.bannerImage) {
      await Offer.updateOne({ _id: o._id }, { $set: { bannerImage } });
      offersUpdated += 1;
    }
  }

  const remaining = await Product.countDocuments({
    $or: [
      { images: { $elemMatch: { $regex: "^data:image/" } } },
      { galleryImages: { $elemMatch: { $regex: "^data:image/" } } },
      { mainImage: { $regex: "^data:image/" } },
    ],
  });
  const remainingOffers = await Offer.countDocuments({ bannerImage: { $regex: "^data:image/" } });

  console.log("\n=== Migration summary ===");
  console.log(`Unique images uploaded : ${uploaded.size}/${unique.size}`);
  console.log(`Products updated       : ${productsUpdated}`);
  console.log(`Offers updated         : ${offersUpdated}`);
  console.log(`Upload failures        : ${failures.length}`);
  console.log(`Products still inline  : ${remaining}`);
  console.log(`Offers still inline    : ${remainingOffers}`);
  console.log(`Backup file            : ${backupFile}`);

  await mongoose.disconnect();
};

run().catch(async (err) => {
  console.error("Migration failed:", err);
  try {
    await mongoose.disconnect();
  } catch {
    // ignore
  }
  process.exit(1);
});
