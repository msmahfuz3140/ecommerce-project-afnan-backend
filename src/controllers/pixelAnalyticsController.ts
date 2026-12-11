import { Request, Response } from "express";
import { createHash, randomUUID } from "crypto";
import { PixelEvent, PixelEventName } from "../models/PixelEvent";
import { isDBConnected, ensureDB } from "../config/db";
import { resolvePixelSettings } from "./settingController";

const ALLOWED_EVENTS: PixelEventName[] = [
  "PageView",
  "ViewContent",
  "AddToCart",
  "InitiateCheckout",
  "Purchase",
];

const MAX_MEMORY_EVENTS = 10000;
const DEDUPE_TTL_MS = 60 * 60 * 1000; // 1 hour
const RATE_LIMIT_WINDOW_MS = 60 * 1000;
const RATE_LIMIT_MAX_EVENTS = 150;

interface StoredPixelEvent {
  eventId: string;
  eventName: PixelEventName;
  pixelId: string;
  path: string;
  url: string;
  referrer: string;
  source: string;
  medium: string;
  visitorId: string;
  sessionId: string;
  value: number;
  currency: string;
  orderId: string;
  contentIds: string[];
  contentName: string;
  numItems: number;
  userAgent: string;
  ipHash: string;
  createdAt: Date;
}

// In-memory fallback, also used to make analytics instantly available after ingest.
const memoryEvents: StoredPixelEvent[] = [];
const seenEventIds = new Map<string, number>();
const rateBuckets = new Map<string, { count: number; resetAt: number }>();

const truncate = (value: unknown, max: number): string => {
  if (typeof value !== "string") return "";
  return value.length > max ? value.slice(0, max) : value;
};

const cleanNumber = (value: unknown): number => {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : 0;
};

const hashIp = (ip: string): string => {
  const salt = process.env.JWT_SECRET || "gaxinmart_pixel_salt";
  return createHash("sha256").update(`${salt}:${ip}`).digest("hex").slice(0, 32);
};

const cleanupDedupe = () => {
  const now = Date.now();
  for (const [id, expiresAt] of seenEventIds.entries()) {
    if (expiresAt <= now) seenEventIds.delete(id);
  }
};

const isRateLimited = (key: string): boolean => {
  const now = Date.now();
  const bucket = rateBuckets.get(key);
  if (!bucket || bucket.resetAt <= now) {
    rateBuckets.set(key, { count: 1, resetAt: now + RATE_LIMIT_WINDOW_MS });
    return false;
  }
  bucket.count += 1;
  return bucket.count > RATE_LIMIT_MAX_EVENTS;
};

const pushMemoryEvent = (event: StoredPixelEvent) => {
  memoryEvents.unshift(event);
  if (memoryEvents.length > MAX_MEMORY_EVENTS) {
    memoryEvents.length = MAX_MEMORY_EVENTS;
  }
};

const normalizeEvent = (body: any, req: Request): StoredPixelEvent | null => {
  if (!body || typeof body !== "object") return null;

  const eventName = String(body.eventName || "").trim() as PixelEventName;
  if (!ALLOWED_EVENTS.includes(eventName)) return null;

  const visitorId = truncate(body.visitorId, 120);
  if (!visitorId) return null;

  const eventId = truncate(body.eventId, 160) || `${eventName}_${randomUUID()}`;
  const path = truncate(body.path, 500) || "/";
  const ip = (req.headers["x-forwarded-for"] as string)?.split(",")[0]?.trim() || req.ip || "";

  return {
    eventId,
    eventName,
    pixelId: truncate(body.pixelId, 40),
    path: path.startsWith("/") ? path : `/${path}`,
    url: truncate(body.url, 1000),
    referrer: truncate(body.referrer, 1000),
    source: truncate(body.source, 120) || "Direct",
    medium: truncate(body.medium, 60) || "direct",
    visitorId,
    sessionId: truncate(body.sessionId, 120),
    value: cleanNumber(body.value),
    currency: truncate(body.currency, 10) || "BDT",
    orderId: truncate(body.orderId, 120),
    contentIds: Array.isArray(body.contentIds)
      ? body.contentIds.slice(0, 50).map((id: unknown) => truncate(id, 120)).filter(Boolean)
      : [],
    contentName: truncate(body.contentName, 300),
    numItems: cleanNumber(body.numItems),
    userAgent: truncate(req.headers["user-agent"], 500),
    ipHash: hashIp(ip),
    createdAt: new Date(),
  };
};

// POST /api/analytics/pixel/events (Public - storefront tracking beacon)
export const trackPixelEvent = async (req: Request, res: Response): Promise<void> => {
  try {
    const ip =
      (req.headers["x-forwarded-for"] as string)?.split(",")[0]?.trim() || req.ip || "unknown";

    if (isRateLimited(ip)) {
      res.status(429).json({ success: false, message: "Too many tracking events. Please slow down." });
      return;
    }

    const event = normalizeEvent(req.body, req);
    if (!event) {
      res.status(400).json({ success: false, message: "Invalid tracking event payload." });
      return;
    }

    cleanupDedupe();

    const existing = seenEventIds.get(event.eventId);
    if (existing && existing > Date.now()) {
      res.status(200).json({ success: true, duplicate: true });
      return;
    }
    seenEventIds.set(event.eventId, Date.now() + DEDUPE_TTL_MS);

    // Keep a local copy first so the dashboard works even during DB hiccups.
    pushMemoryEvent(event);

    try {
      await ensureDB();
      if (isDBConnected()) {
        await PixelEvent.create({
          eventId: event.eventId,
          eventName: event.eventName,
          pixelId: event.pixelId,
          path: event.path,
          url: event.url,
          referrer: event.referrer,
          source: event.source,
          medium: event.medium,
          visitorId: event.visitorId,
          sessionId: event.sessionId,
          value: event.value,
          currency: event.currency,
          orderId: event.orderId,
          contentIds: event.contentIds,
          contentName: event.contentName,
          numItems: event.numItems,
          userAgent: event.userAgent,
          ipHash: event.ipHash,
          createdAt: event.createdAt,
        });
      }
    } catch (dbError: any) {
      // Duplicate key means the event was already stored - safe to ignore.
      if (dbError?.code !== 11000) {
        console.warn("Pixel event DB write failed:", dbError?.message || dbError);
      }
    }

    res.status(201).json({ success: true, received: event.eventName });
  } catch (error: any) {
    console.error("Pixel event ingest error:", error);
    res.status(500).json({ success: false, message: "Failed to record tracking event." });
  }
};

interface DateRange {
  start: Date;
  end: Date;
  label: string;
}

const parseRange = (rangeRaw: unknown, startDateRaw: unknown, endDateRaw: unknown): DateRange => {
  const range = String(rangeRaw || "7days");
  const now = new Date();
  const end = new Date(now);

  if (range === "today") {
    const start = new Date(now);
    start.setHours(0, 0, 0, 0);
    return { start, end, label: "today" };
  }

  if (range === "30days") {
    const start = new Date(now);
    start.setDate(start.getDate() - 29);
    start.setHours(0, 0, 0, 0);
    return { start, end, label: "30days" };
  }

  if (range === "all") {
    return { start: new Date(0), end, label: "all" };
  }

  if (range === "custom" && startDateRaw && endDateRaw) {
    const start = new Date(String(startDateRaw));
    const customEnd = new Date(String(endDateRaw));
    if (!isNaN(start.getTime()) && !isNaN(customEnd.getTime())) {
      start.setHours(0, 0, 0, 0);
      customEnd.setHours(23, 59, 59, 999);
      if (start <= customEnd) {
        return { start, end: customEnd, label: "custom" };
      }
    }
  }

  const start = new Date(now);
  start.setDate(start.getDate() - 6);
  start.setHours(0, 0, 0, 0);
  return { start, end, label: "7days" };
};

const dayKey = (date: Date): string => {
  try {
    return date.toLocaleDateString("en-CA", { timeZone: "Asia/Dhaka" });
  } catch {
    return date.toISOString().slice(0, 10);
  }
};

interface AnalyticsEvent {
  eventName: PixelEventName | string;
  path?: string;
  source?: string;
  medium?: string;
  visitorId?: string;
  sessionId?: string;
  value?: number;
  orderId?: string;
  createdAt: Date | string;
}

const computePixelAnalytics = (
  events: AnalyticsEvent[],
  range: DateRange,
  settings: { pixelId: string; enabled: boolean; updatedAt: string | Date },
  latestEventAt: string | null,
  eventsLast24h: number
) => {
  const summary = {
    pageViews: 0,
    uniqueVisitors: 0,
    sessions: 0,
    viewContent: 0,
    addToCart: 0,
    initiateCheckout: 0,
    purchase: 0,
    purchaseValue: 0,
    eventsTotal: events.length,
    conversionRate: 0,
  };

  const visitors = new Set<string>();
  const sessions = new Set<string>();
  const dailyMap = new Map<
    string,
    {
      date: string;
      pageViews: number;
      visitors: Set<string>;
      viewContent: number;
      addToCart: number;
      initiateCheckout: number;
      purchases: number;
      purchaseValue: number;
    }
  >();
  const sourceMap = new Map<
    string,
    { source: string; medium: string; visitors: Set<string>; pageViews: number; purchases: number }
  >();
  const pageMap = new Map<string, { path: string; pageViews: number; visitors: Set<string> }>();

  for (const event of events) {
    const createdAt = new Date(event.createdAt);
    if (isNaN(createdAt.getTime())) continue;

    const visitorId = event.visitorId || "unknown";
    const sessionId = event.sessionId || `${visitorId}:${dayKey(createdAt)}`;
    const date = dayKey(createdAt);
    const source = event.source || "Direct";
    const medium = event.medium || "direct";
    const path = event.path || "/";

    visitors.add(visitorId);
    if (sessionId) sessions.add(sessionId);

    let daily = dailyMap.get(date);
    if (!daily) {
      daily = {
        date,
        pageViews: 0,
        visitors: new Set<string>(),
        viewContent: 0,
        addToCart: 0,
        initiateCheckout: 0,
        purchases: 0,
        purchaseValue: 0,
      };
      dailyMap.set(date, daily);
    }
    daily.visitors.add(visitorId);

    const sourceKey = `${source}::${medium}`;
    let sourceEntry = sourceMap.get(sourceKey);
    if (!sourceEntry) {
      sourceEntry = {
        source,
        medium,
        visitors: new Set<string>(),
        pageViews: 0,
        purchases: 0,
      };
      sourceMap.set(sourceKey, sourceEntry);
    }
    sourceEntry.visitors.add(visitorId);

    let pageEntry = pageMap.get(path);
    if (!pageEntry) {
      pageEntry = { path, pageViews: 0, visitors: new Set<string>() };
      pageMap.set(path, pageEntry);
    }
    pageEntry.visitors.add(visitorId);

    if (event.eventName === "PageView") {
      summary.pageViews += 1;
      daily.pageViews += 1;
      sourceEntry.pageViews += 1;
      pageEntry.pageViews += 1;
    } else if (event.eventName === "ViewContent") {
      summary.viewContent += 1;
      daily.viewContent += 1;
    } else if (event.eventName === "AddToCart") {
      summary.addToCart += 1;
      daily.addToCart += 1;
    } else if (event.eventName === "InitiateCheckout") {
      summary.initiateCheckout += 1;
      daily.initiateCheckout += 1;
    } else if (event.eventName === "Purchase") {
      const value = Number(event.value) || 0;
      summary.purchase += 1;
      summary.purchaseValue += value;
      daily.purchases += 1;
      daily.purchaseValue += value;
      sourceEntry.purchases += 1;
    }
  }

  summary.uniqueVisitors = visitors.size;
  summary.sessions = sessions.size;
  summary.purchaseValue = Number(summary.purchaseValue.toFixed(2));
  summary.conversionRate =
    summary.pageViews > 0
      ? Number(((summary.purchase / summary.pageViews) * 100).toFixed(2))
      : 0;

  // Fill in zero-value days so date-wise reports always show a continuous timeline.
  const spanDays = Math.floor((range.end.getTime() - range.start.getTime()) / 86400000) + 1;
  if (range.label !== "all" && spanDays > 0 && spanDays <= 120) {
    for (let i = 0; i < spanDays; i += 1) {
      const d = new Date(range.start);
      d.setDate(d.getDate() + i);
      const key = dayKey(d);
      if (!dailyMap.has(key)) {
        dailyMap.set(key, {
          date: key,
          pageViews: 0,
          visitors: new Set<string>(),
          viewContent: 0,
          addToCart: 0,
          initiateCheckout: 0,
          purchases: 0,
          purchaseValue: 0,
        });
      }
    }
  }

  const daily = Array.from(dailyMap.values())
    .sort((a, b) => a.date.localeCompare(b.date))
    .map((d) => ({
      date: d.date,
      pageViews: d.pageViews,
      visitors: d.visitors.size,
      viewContent: d.viewContent,
      addToCart: d.addToCart,
      initiateCheckout: d.initiateCheckout,
      purchases: d.purchases,
      purchaseValue: Number(d.purchaseValue.toFixed(2)),
    }));

  const trafficSources = Array.from(sourceMap.values())
    .map((s) => ({
      source: s.source,
      medium: s.medium,
      visitors: s.visitors.size,
      pageViews: s.pageViews,
      purchases: s.purchases,
    }))
    .sort((a, b) => b.visitors - a.visitors || b.pageViews - a.pageViews)
    .slice(0, 12);

  const topPages = Array.from(pageMap.values())
    .map((p) => ({ path: p.path, pageViews: p.pageViews, visitors: p.visitors.size }))
    .sort((a, b) => b.pageViews - a.pageViews)
    .slice(0, 12);

  return {
    success: true,
    range: range.label,
    startDate: range.start.toISOString(),
    endDate: range.end.toISOString(),
    tracking: {
      pixelId: settings.pixelId,
      enabled: settings.enabled,
      updatedAt: settings.updatedAt,
      lastEventAt: latestEventAt,
      eventsLast24h,
      status: settings.enabled ? (latestEventAt ? "active" : "idle") : "disabled",
    },
    summary,
    daily,
    trafficSources,
    topPages,
    recentEvents: events
      .slice()
      .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime())
      .slice(0, 30)
      .map((e) => ({
        eventName: e.eventName,
        path: e.path || "/",
        source: e.source || "Direct",
        medium: e.medium || "direct",
        value: Number(e.value) || 0,
        orderId: e.orderId || "",
        visitorId: e.visitorId || "",
        createdAt: e.createdAt,
      })),
  };
};

// GET /api/analytics/pixel (Admin Only)
export const getPixelAnalytics = async (req: Request, res: Response): Promise<void> => {
  try {
    const range = parseRange(req.query.range, req.query.startDate, req.query.endDate);
    const settings = await resolvePixelSettings();

    res.setHeader("Cache-Control", "no-store");

    let events: AnalyticsEvent[] = [];
    let latestEventAt: string | null = null;
    let eventsLast24h = 0;

    await ensureDB();

    if (isDBConnected()) {
      const [dbEvents, latest, last24hCount] = await Promise.all([
        PixelEvent.find({ createdAt: { $gte: range.start, $lte: range.end } })
          .select(
            "eventName path source medium visitorId sessionId value orderId createdAt"
          )
          .sort({ createdAt: -1 })
          .limit(50000)
          .lean(),
        PixelEvent.findOne({}).select("createdAt").sort({ createdAt: -1 }).lean(),
        PixelEvent.countDocuments({
          createdAt: { $gte: new Date(Date.now() - 24 * 60 * 60 * 1000) },
        }),
      ]);

      events = dbEvents as unknown as AnalyticsEvent[];
      latestEventAt = latest?.createdAt ? new Date(latest.createdAt).toISOString() : null;
      eventsLast24h = last24hCount;

      // If the DB is reachable but empty, fall back to this instance's memory buffer.
      if (events.length === 0 && memoryEvents.length > 0) {
        events = memoryEvents.filter(
          (e) => e.createdAt >= range.start && e.createdAt <= range.end
        );
      }
    } else {
      events = memoryEvents.filter(
        (e) => e.createdAt >= range.start && e.createdAt <= range.end
      );
      const newest = memoryEvents[0];
      latestEventAt = newest ? newest.createdAt.toISOString() : null;
      eventsLast24h = memoryEvents.filter(
        (e) => e.createdAt >= new Date(Date.now() - 24 * 60 * 60 * 1000)
      ).length;
    }

    const result = computePixelAnalytics(events, range, settings, latestEventAt, eventsLast24h);
    res.json(result);
  } catch (error: any) {
    console.error("Pixel analytics calculation error:", error);
    res.status(500).json({
      success: false,
      message: error?.message || "Failed to calculate Pixel analytics",
    });
  }
};
