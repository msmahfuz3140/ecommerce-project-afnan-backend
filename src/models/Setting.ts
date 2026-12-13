import mongoose, { Document, Schema } from "mongoose";

export interface IDeliverySettings {
  dhaka: number;
  nearDhaka: number;
  outsideDhaka: number;
  fastDelivery: number;
}

export interface IPixelSettings {
  pixelId: string;
  enabled: boolean;
  updatedAt?: Date | string;
}

export interface ISetting extends Document {
  key: string;
  deliverySettings: IDeliverySettings;
  pixelSettings: IPixelSettings;
  updatedAt: Date;
}

const SettingSchema = new Schema<ISetting>(
  {
    key: {
      type: String,
      required: true,
      unique: true,
      default: "general_settings",
    },
    deliverySettings: {
      dhaka: { type: Number, default: 70 },
      nearDhaka: { type: Number, default: 100 },
      outsideDhaka: { type: Number, default: 130 },
      // Inside Dhaka express delivery (4 hours) with our own courier.
      fastDelivery: { type: Number, default: 140 },
    },
    pixelSettings: {
      pixelId: { type: String, default: "1689586256235575", trim: true },
      enabled: { type: Boolean, default: true },
      updatedAt: { type: Date, default: Date.now },
    },
  },
  {
    timestamps: true,
    strict: false,
  }
);

export const Setting = mongoose.model<ISetting>("Setting", SettingSchema);
