import { Request, Response } from "express";
import { Product } from "../models/Product";
import { mockProducts } from "../data/mockData";
import { isDBConnected, ensureDB } from "../config/db";
import { clearProductCache, createSlug } from "./productController";

/**
 * Product API Import
 * ------------------
 * Admin can paste a supplier / reseller API URL (or an example code snippet that
 * contains the URL). The backend fetches the remote JSON, normalises the most
 * common product shapes (own API, WooCommerce, Shopify, FakeStore style) and
 * returns a preview. After the admin confirms, the selected products are inserted
 * into the GAXIN MART database.
 */

interface NormalizedImportProduct {
  name: string;
  description: string;
  category: string;
  subCategory?: string;
  buyPrice: number;
  sellPrice: number;
  originalPrice: number;
  stock: number;
  images: string[];
  specifications: Record<string, string>;
  externalId?: string;
  sourceHost?: string;
}

const MAX_REMOTE_ITEMS = 500;
const MAX_IMPORT_ITEMS = 200;

const decodeEscapes = (value: string): string =>
  value.replace(/\\\//g, "/").replace(/\\u0026/gi, "&").replace(/\\u003d/gi, "=");

const extractUrl = (raw: string): string | null => {
  const text = decodeEscapes(String(raw || "").trim());
  if (!text) return null;

  const match = text.match(/https?:\/\/[^\s"'`<>]+/i);
  if (!match) return null;

  return match[0].replace(/[),.;]+$/g, "");
};

const parseExplicitHeaders = (input: unknown): Record<string, string> => {
  if (!input) return {};

  let data: any = input;
  if (typeof input === "string") {
    try {
      data = JSON.parse(input);
    } catch {
      return {};
    }
  }

  if (!data || typeof data !== "object" || Array.isArray(data)) return {};

  const headers: Record<string, string> = {};
  Object.entries(data).forEach(([key, value]) => {
    const cleanKey = String(key || "").trim();
    if (!cleanKey || value === undefined || value === null) return;
    if (typeof value !== "string" && typeof value !== "number") return;
    headers[cleanKey] = String(value);
  });
  return headers;
};

/** Pull common auth headers out of a pasted fetch/axios code snippet. */
const parseHeadersFromCode = (raw: string): Record<string, string> => {
  const headers: Record<string, string> = {};
  const text = String(raw || "");

  const authMatch =
    text.match(/authorization["']?\s*[:=]\s*["']([^"']+)["']/i) ||
    text.match(/["']authorization["']\s*:\s*["']([^"']+)["']/i);
  if (authMatch && authMatch[1]) headers.Authorization = authMatch[1].trim();

  const bearerMatch = text.match(/Bearer\s+[A-Za-z0-9._\-]+/);
  if (!headers.Authorization && bearerMatch) headers.Authorization = bearerMatch[0].trim();

  const apiKeyMatch =
    text.match(/(?:x-api-key|api[-_]?key|apikey)["']?\s*[:=]\s*["']([^"']+)["']/i) ||
    text.match(/["'](?:x-api-key|api[-_]?key|apikey)["']\s*:\s*["']([^"']+)["']/i);
  if (apiKeyMatch && apiKeyMatch[1]) headers["x-api-key"] = apiKeyMatch[1].trim();

  return headers;
};

const fetchRemoteJson = async (url: string, headers: Record<string, string>): Promise<any> => {
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(url);
  } catch {
    throw new Error("API URL-টি সঠিক নয়। অনুগ্রহ করে সম্পূর্ণ https:// লিংক দিন।");
  }

  if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
    throw new Error("শুধুমাত্র http অথবা https API URL সমর্থিত।");
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20000);

  try {
    const response = await fetch(parsedUrl.toString(), {
      method: "GET",
      redirect: "follow",
      signal: controller.signal,
      headers: {
        Accept: "application/json",
        "User-Agent": "GAXINMART-Product-Importer/1.0",
        ...headers,
      },
    });

    if (!response.ok) {
      throw new Error(`রিমোট API ${response.status} স্ট্যাটাস রিটার্ন করেছে।`);
    }

    const contentLength = Number(response.headers.get("content-length") || 0);
    if (contentLength > 10 * 1024 * 1024) {
      throw new Error("API রেসপন্স ১০ MB-এর বেশি বড়, ইমপোর্ট করা সম্ভব নয়।");
    }

    const text = await response.text();
    if (!text || !text.trim()) {
      throw new Error("রিমোট API কোনো ডেটা রিটার্ন করেনি।");
    }
    if (text.length > 10 * 1024 * 1024) {
      throw new Error("API রেসপন্স ১০ MB-এর বেশি বড়, ইমপোর্ট করা সম্ভব নয়।");
    }

    try {
      return JSON.parse(text);
    } catch {
      // Support JSONP style responses: callback({ ... })
      const start = text.indexOf("(");
      const end = text.lastIndexOf(")");
      if (start !== -1 && end > start) {
        try {
          return JSON.parse(text.slice(start + 1, end));
        } catch {
          // ignore
        }
      }
      throw new Error("রিমোট API থেকে বৈধ JSON ডেটা পাওয়া যায়নি।");
    }
  } catch (error: any) {
    if (error?.name === "AbortError") {
      throw new Error("রিমোট API ২০ সেকেন্ডের মধ্যে সাড়া দেয়নি। আবার চেষ্টা করুন।");
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
};

const ARRAY_KEYS = [
  "products",
  "items",
  "data",
  "result",
  "results",
  "records",
  "list",
  "catalog",
  "rows",
  "productList",
  "product_list",
];

const findProductArray = (payload: any, depth = 0): any[] | null => {
  if (Array.isArray(payload)) return payload;
  if (!payload || typeof payload !== "object" || depth > 4) return null;

  for (const key of ARRAY_KEYS) {
    if (Array.isArray((payload as any)[key])) return (payload as any)[key];
  }

  for (const key of ARRAY_KEYS) {
    const nested = findProductArray((payload as any)[key], depth + 1);
    if (nested) return nested;
  }

  return null;
};

const parseNumber = (value: unknown): number | undefined => {
  if (value === null || value === undefined || value === "") return undefined;
  if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
  if (typeof value === "boolean") return undefined;
  if (typeof value === "object") return undefined;

  const cleaned = String(value).replace(/,/g, "").replace(/[^\d.-]/g, "");
  if (!cleaned || cleaned === "-" || cleaned === ".") return undefined;
  const parsed = Number(cleaned);
  return Number.isFinite(parsed) ? parsed : undefined;
};

const pickString = (...values: unknown[]): string => {
  for (const value of values) {
    if (typeof value === "string" && value.trim()) return value.trim();
    if (typeof value === "number" && Number.isFinite(value)) return String(value);
  }
  return "";
};

const stripHtml = (value: unknown): string => {
  const text = typeof value === "string" ? value : "";
  return text
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/\s+/g, " ")
    .trim();
};

const toAbsoluteUrl = (value: string, baseUrl: string): string => {
  const raw = String(value || "").trim();
  if (!raw) return "";
  try {
    return new URL(raw, baseUrl).toString();
  } catch {
    return raw;
  }
};

const collectImages = (item: any, baseUrl: string): string[] => {
  const images: string[] = [];

  const push = (value: any) => {
    if (!value) return;
    if (typeof value === "string") {
      const trimmed = value.trim();
      if (!trimmed) return;
      if (trimmed.startsWith("data:image/")) return;
      const absolute = toAbsoluteUrl(trimmed, baseUrl);
      if (absolute && !images.includes(absolute)) images.push(absolute);
      return;
    }
    if (Array.isArray(value)) {
      value.forEach(push);
      return;
    }
    if (typeof value === "object") {
      push(
        value.src ||
          value.url ||
          value.image ||
          value.imageUrl ||
          value.image_url ||
          value.secure_url ||
          value.thumbnail ||
          value.path
      );
      if (Array.isArray(value.data)) push(value.data);
    }
  };

  [
    item.images,
    item.image,
    item.mainImage,
    item.main_image,
    item.thumbnail,
    item.thumbnail_url,
    item.featured_image,
    item.featuredImage,
    item.photos,
    item.pictures,
    item.galleryImages,
    item.gallery_images,
    item.media,
  ].forEach(push);

  if (images.length === 0 && Array.isArray(item.variants) && item.variants[0]) {
    push(item.variants[0].image || item.variants[0].featured_image);
  }

  return images.slice(0, 6);
};

const normaliseCategory = (item: any): string => {
  const raw =
    item.category ??
    item.categories ??
    item.collection ??
    item.product_type ??
    item.productType ??
    item.type;

  if (typeof raw === "string") return raw.trim();

  if (Array.isArray(raw)) {
    for (const entry of raw) {
      if (typeof entry === "string" && entry.trim()) return entry.trim();
      if (entry && typeof entry === "object") {
        const name = pickString(entry.name, entry.title, entry.slug);
        if (name) return name;
      }
    }
  }

  if (raw && typeof raw === "object") {
    return pickString(raw.name, raw.title, raw.slug);
  }

  return "";
};

const normaliseSpecifications = (item: any): Record<string, string> => {
  const specs: Record<string, string> = {};
  const raw = item.specifications || item.specs || item.attributes || item.properties;

  if (Array.isArray(raw)) {
    raw.forEach((entry: any) => {
      if (!entry || typeof entry !== "object") return;
      const key = pickString(entry.name, entry.key, entry.label, entry.title);
      if (!key) return;
      const value = Array.isArray(entry.options)
        ? entry.options.map((option: any) => (typeof option === "string" ? option : pickString(option?.name, option?.value))).filter(Boolean).join(", ")
        : pickString(entry.value, entry.option, entry.text);
      if (value) specs[key] = value;
    });
  } else if (raw && typeof raw === "object") {
    Object.entries(raw).forEach(([key, value]) => {
      const cleanKey = String(key || "").trim();
      if (!cleanKey || value === null || value === undefined) return;
      if (typeof value === "object") return;
      specs[cleanKey] = String(value);
    });
  }

  return specs;
};

const looksLikeProduct = (payload: any): boolean => {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return false;
  return Boolean(
    payload.name ||
      payload.title ||
      payload.productName ||
      payload.product_name ||
      payload.sellPrice ||
      payload.price
  );
};

const normaliseRemoteProduct = (
  item: any,
  options: { sourceHost: string; baseUrl: string; categoryOverride?: string }
): NormalizedImportProduct | null => {
  if (!item || typeof item !== "object") return null;

  const name = pickString(item.name, item.title, item.productName, item.product_name);
  if (!name) return null;

  const sellPrice =
    parseNumber(
      item.sellPrice ??
        item.sell_price ??
        item.salePrice ??
        item.sale_price ??
        item.sellingPrice ??
        item.selling_price ??
        item.price ??
        item.regular_price
    ) ??
    parseNumber(item.variants?.[0]?.price) ??
    0;

  // A product without any usable price would look broken in the storefront.
  if (sellPrice <= 0) return null;

  const originalPriceCandidate =
    parseNumber(
      item.originalPrice ??
        item.original_price ??
        item.oldPrice ??
        item.old_price ??
        item.compare_at_price ??
        item.mrp ??
        item.regular_price
    ) ?? sellPrice;

  const buyPrice =
    parseNumber(
      item.buyPrice ??
        item.buy_price ??
        item.costPrice ??
        item.cost_price ??
        item.cost ??
        item.purchase_price
    ) ?? 0;

  const variantStock = Array.isArray(item.variants)
    ? item.variants.reduce((sum: number, variant: any) => sum + (parseNumber(variant?.inventory_quantity ?? variant?.stock ?? variant?.quantity) || 0), 0)
    : undefined;

  const stock =
    parseNumber(
      item.stock ??
        item.stockQuantity ??
        item.stock_quantity ??
        item.quantity ??
        item.qty ??
        item.inventory_quantity ??
        item.available_quantity
    ) ?? variantStock ?? 50;

  const description =
    stripHtml(
      item.description ??
        item.short_description ??
        item.shortDescription ??
        item.body_html ??
        item.details ??
        item.summary
    ) || name;

  const externalId = pickString(
    item.externalId,
    item.external_id,
    item.id,
    item._id,
    item.sku,
    item.handle,
    item.product_id,
    item.productId
  );

  const images = collectImages(item, options.baseUrl);
  const specifications = normaliseSpecifications(item);

  return {
    name,
    description,
    category: (options.categoryOverride || normaliseCategory(item) || "others").trim(),
    subCategory: pickString(item.subCategory, item.sub_category),
    buyPrice: Math.max(0, buyPrice),
    sellPrice: Math.max(0, sellPrice),
    originalPrice: Math.max(sellPrice, originalPriceCandidate),
    stock: Math.max(0, Math.floor(stock)),
    images,
    specifications,
    externalId: externalId || undefined,
    sourceHost: options.sourceHost,
  };
};

// POST /api/products/import/preview (Admin Only)
export const previewImportProducts = async (req: Request, res: Response): Promise<void> => {
  try {
    const source = String(req.body?.source || "").trim();
    if (!source) {
      res.status(400).json({ success: false, message: "API URL অথবা API কোড পেস্ট করুন।" });
      return;
    }

    const url = extractUrl(source);
    if (!url) {
      res.status(400).json({
        success: false,
        message: "পেস্ট করা টেক্সটে কোনো বৈধ http/https API URL পাওয়া যায়নি।",
      });
      return;
    }

    const headers = {
      ...parseHeadersFromCode(source),
      ...parseExplicitHeaders(req.body?.headers),
    };

    const payload = await fetchRemoteJson(url, headers);

    let rawItems = findProductArray(payload);
    if (!rawItems && looksLikeProduct(payload)) rawItems = [payload];

    if (!rawItems || rawItems.length === 0) {
      res.status(422).json({
        success: false,
        message: "API থেকে পণ্যের তালিকা পাওয়া যায়নি। API JSON-এ products/items/data অ্যারে আছে কিনা যাচাই করুন।",
      });
      return;
    }

    const sourceHost = new URL(url).hostname;
    const products: NormalizedImportProduct[] = [];
    const seen = new Set<string>();
    let skipped = 0;

    for (const rawItem of rawItems.slice(0, MAX_REMOTE_ITEMS)) {
      const normalised = normaliseRemoteProduct(rawItem, {
        sourceHost,
        baseUrl: url,
        categoryOverride: String(req.body?.category || "").trim() || undefined,
      });

      if (!normalised) {
        skipped += 1;
        continue;
      }

      const dedupeKey = (normalised.externalId || normalised.name).toLowerCase();
      if (seen.has(dedupeKey)) {
        skipped += 1;
        continue;
      }
      seen.add(dedupeKey);
      products.push(normalised);
    }

    if (products.length === 0) {
      res.status(422).json({
        success: false,
        message: "API-তে পণ্য পাওয়া গেছে, কিন্তু নাম/দাম সহ বৈধ কোনো পণ্য শনাক্ত করা যায়নি।",
        total: rawItems.length,
        skipped,
      });
      return;
    }

    res.json({
      success: true,
      sourceUrl: url,
      sourceHost,
      total: rawItems.length,
      valid: products.length,
      skipped,
      truncated: products.length > MAX_IMPORT_ITEMS,
      products: products.slice(0, MAX_IMPORT_ITEMS),
    });
  } catch (error: any) {
    console.error("Product import preview failed:", error);
    res.status(400).json({
      success: false,
      message: error?.message || "রিমোট API থেকে পণ্য আনা সম্ভব হয়নি।",
    });
  }
};

// POST /api/products/import (Admin Only)
export const importProducts = async (req: Request, res: Response): Promise<void> => {
  res.set("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");

  try {
    const incoming = Array.isArray(req.body?.products) ? req.body.products : [];
    if (incoming.length === 0) {
      res.status(400).json({ success: false, message: "ইমপোর্ট করার জন্য অন্তত একটি পণ্য নির্বাচন করুন।" });
      return;
    }

    const connected = await ensureDB();
    if (!connected || !isDBConnected()) {
      res.status(503).json({
        success: false,
        message: "ডাটাবেজ সার্ভারের সাথে সংযোগ স্থাপন করা সম্ভব হয়নি। পণ্য ইমপোর্ট করা যায়নি।",
      });
      return;
    }

    const sourceUrl = String(req.body?.sourceUrl || "").trim();
    let sourceHost = "API Import";
    try {
      if (sourceUrl) sourceHost = new URL(sourceUrl).hostname;
    } catch {
      // keep default label
    }

    const categoryOverride = String(req.body?.category || "").trim();
    const normalised: NormalizedImportProduct[] = [];
    const seenNames = new Set<string>();
    let invalid = 0;
    let duplicatesInPayload = 0;

    for (const rawItem of incoming.slice(0, MAX_IMPORT_ITEMS)) {
      const product = normaliseRemoteProduct(rawItem, {
        sourceHost,
        baseUrl: sourceUrl || "https://gaxinmart.shop",
        categoryOverride: categoryOverride || undefined,
      });

      if (!product) {
        invalid += 1;
        continue;
      }

      const key = product.name.trim().toLowerCase();
      if (seenNames.has(key)) {
        duplicatesInPayload += 1;
        continue;
      }

      seenNames.add(key);
      normalised.push(product);
    }

    if (normalised.length === 0) {
      res.status(400).json({
        success: false,
        message: "নির্বাচিত পণ্যগুলোর মধ্যে ইমপোর্ট করার মতো বৈধ পণ্য পাওয়া যায়নি।",
      });
      return;
    }

    // Skip products that already exist with the same name (case-insensitive).
    const names = normalised.map((product) => product.name);
    const existing = await Product.find({ name: { $in: names } })
      .select("name")
      .lean();

    const existingNames = new Set(existing.map((entry: any) => String(entry.name || "").trim().toLowerCase()));

    const toInsert: NormalizedImportProduct[] = [];
    let alreadyExists = 0;

    for (const product of normalised) {
      const key = product.name.trim().toLowerCase();
      if (existingNames.has(key)) {
        alreadyExists += 1;
        continue;
      }
      existingNames.add(key);
      toInsert.push(product);
    }

    if (toInsert.length === 0) {
      res.json({
        success: true,
        imported: 0,
        skipped: invalid + duplicatesInPayload + alreadyExists,
        alreadyExists,
        message: "সব পণ্যই আগে থেকেই ডাটাবেজে আছে, নতুন কোনো পণ্য ইমপোর্ট হয়নি।",
      });
      return;
    }

    const insertedDocs: any[] = [];
    const failed: string[] = [];

    // Insert in small concurrent batches so one bad row cannot fail the whole import.
    const BATCH_SIZE = 10;
    for (let index = 0; index < toInsert.length; index += BATCH_SIZE) {
      const batch = toInsert.slice(index, index + BATCH_SIZE);
      const results = await Promise.allSettled(
        batch.map((product) => {
          const discount =
            product.originalPrice > product.sellPrice
              ? Math.round(((product.originalPrice - product.sellPrice) / product.originalPrice) * 100)
              : 0;

          const specifications: Record<string, string> = {
            ...product.specifications,
            "ইমপোর্ট সোর্স": product.sourceHost || sourceHost,
          };
          if (product.externalId) specifications["সোর্স আইডি"] = product.externalId;

          const doc = new Product({
            name: product.name,
            slug: createSlug(product.name),
            description: product.description,
            category: (categoryOverride || product.category || "others").trim(),
            subCategory: product.subCategory || "",
            buyPrice: product.buyPrice,
            costPrice: product.buyPrice,
            sellPrice: product.sellPrice,
            basePrice: product.sellPrice,
            originalPrice: product.originalPrice,
            oldPrice: product.originalPrice,
            stock: product.stock,
            inStock: product.stock > 0,
            images: product.images,
            mainImage: product.images[0] || "",
            galleryImages: product.images,
            isOffer: discount > 0,
            isHotDeal: discount > 0,
            offerBadge: discount > 0 ? `${discount}% OFF` : "",
            isFeatured: false,
            isActive: true,
            specifications,
          });

          return doc.save();
        })
      );

      results.forEach((result, idx) => {
        if (result.status === "fulfilled") {
          insertedDocs.push(result.value);
        } else {
          failed.push(batch[idx]?.name || "অজানা পণ্য");
        }
      });
    }

    if (insertedDocs.length === 0) {
      res.status(500).json({
        success: false,
        message: "পণ্য ইমপোর্ট করা সম্ভব হয়নি। আবার চেষ্টা করুন।",
        failed,
      });
      return;
    }

    insertedDocs.forEach((doc) => {
      mockProducts.unshift({ ...doc.toObject(), _id: doc._id.toString() } as any);
    });
    clearProductCache();

    const skipped = invalid + duplicatesInPayload + alreadyExists + failed.length;

    res.json({
      success: true,
      imported: insertedDocs.length,
      skipped,
      alreadyExists,
      failed,
      message: `${insertedDocs.length}টি পণ্য সফলভাবে ইমপোর্ট হয়েছে${
        skipped > 0 ? `, ${skipped}টি বাদ গেছে` : ""
      }।`,
      products: insertedDocs.map((doc) => ({
        _id: doc._id.toString(),
        name: doc.name,
        slug: doc.slug,
        images: doc.images,
        sellPrice: doc.sellPrice,
        stock: doc.stock,
      })),
    });
  } catch (error: any) {
    console.error("Product import failed:", error);
    res.status(500).json({
      success: false,
      message: error?.message || "পণ্য ইমপোর্ট করতে সমস্যা হয়েছে।",
    });
  }
};
