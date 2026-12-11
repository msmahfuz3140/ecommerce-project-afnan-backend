import mongoose, { Document, Schema } from "mongoose";

export type PixelEventName =
  | "PageView"
  | "ViewContent"
  | "AddToCart"
  | "InitiateCheckout"
  | "Purchase";

export interface IPixelEvent extends Document {
  eventId: string;
  eventName: PixelEventName;
  pixelId: string;
  path: string;
  url?: string;
  referrer?: string;
  source: string;
  medium: string;
  visitorId: string;
  sessionId: string;
  value?: number;
  currency?: string;
  orderId?: string;
  contentIds?: string[];
  contentName?: string;
  numItems?: number;
  userAgent?: string;
  ipHash?: string;
  createdAt: Date;
}

const PixelEventSchema = new Schema<IPixelEvent>(
  {
    eventId: {
      type: String,
      required: true,
      unique: true,
      index: true,
      trim: true,
      maxlength: 160,
    },
    eventName: {
      type: String,
      required: true,
      enum: ["PageView", "ViewContent", "AddToCart", "InitiateCheckout", "Purchase"],
      index: true,
    },
    pixelId: {
      type: String,
      default: "",
      trim: true,
      maxlength: 40,
    },
    path: {
      type: String,
      default: "/",
      trim: true,
      maxlength: 500,
    },
    url: {
      type: String,
      default: "",
      maxlength: 1000,
    },
    referrer: {
      type: String,
      default: "",
      maxlength: 1000,
    },
    source: {
      type: String,
      default: "Direct",
      trim: true,
      maxlength: 120,
      index: true,
    },
    medium: {
      type: String,
      default: "direct",
      trim: true,
      maxlength: 60,
    },
    visitorId: {
      type: String,
      required: true,
      trim: true,
      maxlength: 120,
      index: true,
    },
    sessionId: {
      type: String,
      default: "",
      trim: true,
      maxlength: 120,
    },
    value: {
      type: Number,
      default: 0,
      min: 0,
    },
    currency: {
      type: String,
      default: "BDT",
      maxlength: 10,
    },
    orderId: {
      type: String,
      default: "",
      maxlength: 120,
    },
    contentIds: {
      type: [String],
      default: [],
    },
    contentName: {
      type: String,
      default: "",
      maxlength: 300,
    },
    numItems: {
      type: Number,
      default: 0,
      min: 0,
    },
    userAgent: {
      type: String,
      default: "",
      maxlength: 500,
    },
    ipHash: {
      type: String,
      default: "",
      maxlength: 128,
    },
  },
  {
    timestamps: { createdAt: true, updatedAt: false },
  }
);

PixelEventSchema.index({ createdAt: -1 });
PixelEventSchema.index({ eventName: 1, createdAt: -1 });
PixelEventSchema.index({ visitorId: 1, createdAt: -1 });

export const PixelEvent = mongoose.model<IPixelEvent>("PixelEvent", PixelEventSchema);
