// Which bundles are out of stock. A row means "out of stock"; removing the row puts it back on sale.
// "*" means "all": ("express", "*", "*") pauses every Express bundle, ("normal", "mtn", "*") every MTN bundle on Normal.
import sql from "./db.js";
import { forget, memo } from "./memo.js";

const DELIVERIES = ["normal", "express", "verified"];
const NETWORKS = ["mtn", "telecel", "airteltigo"];

const norm = (s) =>
  String(s ?? "")
    .trim()
    .toLowerCase();
const normSize = (s) =>
  String(s ?? "")
    .trim()
    .toUpperCase()
    .replace(/\s+/g, ""); // "5 gb" becomes "5GB"; "*" stays "*"
const hit = (rule, value) => rule === "*" || rule === value;

// Read at most once every 15 seconds, however many people ask
const loadRules = () =>
  memo("bundle-stock:rules", 15_000, async () => {
    try {
      return await sql`SELECT delivery, network, size FROM bundle_stock_rules`;
    } catch (error) {
      console.error(
        "[stock] could not read the rules, so everything stays on sale:",
        error.message,
      );
      return [];
    }
  });

export const isOut = (rules, delivery, network, size) =>
  rules.some(
    (r) =>
      hit(r.delivery, norm(delivery)) &&
      hit(r.network, norm(network)) &&
      hit(norm(r.size), norm(size)),
  );

// Adds inStock to every bundle of a price book: { delivery: { network: [{ size, price }] } }
export async function annotateStock(book) {
  const rules = await loadRules();
  const out = {};
  for (const [delivery, nets] of Object.entries(book)) {
    out[delivery] = {};
    for (const [network, list] of Object.entries(nets)) {
      out[delivery][network] = list.map((b) => ({
        ...b,
        inStock: !isOut(rules, delivery, network, b.size),
      }));
    }
  }
  return out;
}

export function registerBundleStockRoutes(
  app,
  { adminGuard, buildCatalog } = {},
) {
  // Public. Asked just before payment: which of these bundles are out of stock?
  app.post("/api/mobile/stock/check", async (req, res) => {
    try {
      const lines = Array.isArray(req.body?.lines)
        ? req.body.lines.slice(0, 500)
        : [];
      const rules = await loadRules();
      const seen = new Set();
      const outOfStock = [];
      for (const l of lines) {
        const delivery = norm(l?.delivery);
        const network = norm(l?.network);
        const size = normSize(l?.size);
        const key = `${delivery}|${network}|${size}`;
        if (seen.has(key)) continue;
        seen.add(key);
        if (isOut(rules, delivery, network, size))
          outOfStock.push({ delivery, network, size });
      }
      return res.json({ success: true, outOfStock });
    } catch (error) {
      console.error("[stock] check failed:", error.message);
      return res.json({ success: true, outOfStock: [] }); // a check that cannot run never blocks a sale
    }
  });

  // ===== Admin only =====
  if (!adminGuard) return;

  app.get("/api/internal/bundle-stock", adminGuard, async (req, res) => {
    try {
      const rules =
        await sql`SELECT delivery, network, size FROM bundle_stock_rules ORDER BY delivery, network, size`;
      const catalog = buildCatalog ? await annotateStock(buildCatalog()) : {};
      return res.json({ success: true, rules, catalog });
    } catch (error) {
      console.error("[stock] admin read failed:", error.message);
      return res
        .status(500)
        .json({ success: false, message: "Could not load the stock list." });
    }
  });

  app.put("/api/internal/bundle-stock", adminGuard, async (req, res) => {
    try {
      const delivery = norm(req.body?.delivery);
      const network = norm(req.body?.network);
      const size = normSize(req.body?.size);
      const bad = (message) =>
        res.status(400).json({ success: false, message });

      if (typeof req.body?.inStock !== "boolean")
        return bad("Say whether it is in stock.");
      if (
        !["*", ...DELIVERIES].includes(delivery) ||
        !["*", ...NETWORKS].includes(network)
      )
        return bad("Unknown delivery option or network.");
      if (size !== "*" && !/^\d+(\.\d+)?GB$/.test(size))
        return bad("Unknown size.");
      if (size !== "*" && (delivery === "*" || network === "*"))
        return bad(
          "Choose a delivery option and a network for a single bundle.",
        );

      if (req.body.inStock) {
        await sql`DELETE FROM bundle_stock_rules WHERE delivery = ${delivery} AND network = ${network} AND size = ${size}`;
      } else {
        await sql`INSERT INTO bundle_stock_rules (delivery, network, size) VALUES (${delivery}, ${network}, ${size})
                  ON CONFLICT (delivery, network, size) DO UPDATE SET updated_at = NOW()`;
      }
      forget("bundle-stock:rules"); // the change shows at once
      return res.json({ success: true });
    } catch (error) {
      console.error("[stock] admin save failed:", error.message);
      return res
        .status(500)
        .json({ success: false, message: "Could not save the change." });
    }
  });
}
