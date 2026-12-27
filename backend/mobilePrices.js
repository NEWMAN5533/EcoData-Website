// The bundle prices for every delivery option, read from the same price files the server uses.
// Prices EXCLUDE the 1.95% payment fee: the checkout adds that once, on the whole total.
import { DATAMART_SELLING_PRICES } from "../services/datamartSellingPrice.js";
import { annotateStock } from "./bundleStock.js";
import {
  AT_SELLING_PRICES,
  SELLING_PRICES,
  TELECEL_SELLING_PRICES,
} from "../frontend/sellingPrice.js"; // change the path or file name if yours differs

// MTN on SwiftData has three prices per size. Ordinary customers pay "userPrice".
// Use "promoPrice" here for the lower price.
const MTN_TIER = "userPrice";

const clean = (rows) =>
  rows
    .map((r) => ({ volume: Number(r.volume), price: Number(r.price) }))
    .filter(
      (r) =>
        Number.isFinite(r.volume) &&
        r.volume > 0 &&
        Number.isFinite(r.price) &&
        r.price > 0,
    )
    .sort((a, b) => a.volume - b.volume)
    .map((r) => ({
      size: `${r.volume}GB`,
      price: Math.round(r.price * 100) / 100,
    }));

const fromObject = (obj = {}) =>
  clean(Object.entries(obj).map(([volume, price]) => ({ volume, price })));

export function build() {
  // Express and Verified are fulfilled by SwiftData
  const swiftdata = {
    mtn: clean(
      SELLING_PRICES.map((r) => ({ volume: r.volume, price: r[MTN_TIER] })),
    ),
    telecel: clean(TELECEL_SELLING_PRICES),
    airteltigo: clean(AT_SELLING_PRICES),
  };
  // Normal is fulfilled by DataMart
  const datamart = {
    mtn: fromObject(DATAMART_SELLING_PRICES.mtn),
    telecel: fromObject(DATAMART_SELLING_PRICES.telecel),
    airteltigo: fromObject(DATAMART_SELLING_PRICES.at),
  };
  return { normal: datamart, express: swiftdata, verified: swiftdata };
}

export function registerMobilePriceRoutes(app) {
  // Public: the landing page shows prices to visitors who are not signed in
  app.get("/api/mobile/prices", async (req, res) => {
    try {
      const prices = await annotateStock(build()); // adds inStock to every bundle
      res.set("Cache-Control", "public, max-age=15");
      return res.json({ success: true, prices, updatedAt: Date.now() });
    } catch (error) {
      console.error("[prices] could not build the price list:", error.message);
      return res.status(500).json({ success: false, message: "Prices are unavailable right now." });
    }
  });
}