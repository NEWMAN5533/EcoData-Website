import crypto from "node:crypto";
import { getAuth } from "@clerk/express";
import { v2 as cloudinary } from "cloudinary";
import multer from "multer";
import sql from "./db.js";
import { forget, memo } from "./memo.js";

const FEE_RATE = 0.0195; // the same payment fee as the bundles. Use 0 for no fee on products.
const STATUSES = ["paid", "processing", "delivered", "cancelled", "refund_due"];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const round2 = (n) => Math.round(n * 100) / 100;
const text = (v, max) =>
  String(v ?? "")
    .trim()
    .slice(0, max);
const slugify = (s) =>
  String(s)
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^\w\s-]/g, "")
    .trim()
    .replace(/[\s_-]+/g, "-")
    .slice(0, 60);

// The website uses this same expression, so both sides agree to the pesewa
const totalFor = (unit, qty) => {
  const subtotal = round2(unit * qty);
  return {
    subtotal,
    amount: Math.round(subtotal * (1 + FEE_RATE) * 100) / 100,
  };
};



const IMAGE_TYPES = /^image\/(jpe?g|pjpeg|png|webp|heic|heif|avif)$/i;
const IMAGE_EXT = /\.(jpe?g|png|webp|heic|heif|avif)$/i;

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 8 * 1024 * 1024, files: 6 },
  fileFilter: (req, file, cb) => {
    // Some phones and file pickers send no type at all, so the end of the name is checked too.
    // Cloudinary then checks the picture itself.
    const unknown = !file.mimetype || file.mimetype === "application/octet-stream";
    const ok = IMAGE_TYPES.test(file.mimetype) || (unknown && IMAGE_EXT.test(file.originalname));
    if (!ok) (req.rejectedFiles ??= []).push(`${file.originalname} (${file.mimetype || "no type"})`);
    cb(null, ok);
  },
});


const toCloudinary = (buffer) =>
  new Promise((resolve, reject) => {
    cloudinary.uploader
      .upload_stream(
        {
          folder: "ecodata/products",
          resource_type: "image",
          transformation: [
            { width: 1600, height: 1600, crop: "limit" },
            { quality: "auto", fetch_format: "auto" },
          ],
        },
        (error, result) => (error ? reject(error) : resolve(result)),
      )
      .end(buffer);
  });

// ---- shapes sent to the website ----
const toProduct = (r) => ({
  id: r.id,
  slug: r.slug,
  title: r.title,
  summary: r.summary,
  category: r.category,
  price: Number(r.price),
  oldPrice: r.old_price == null ? null : Number(r.old_price),
  stock: r.stock,
  inStock: r.stock === null || r.stock > 0,
  images: Array.isArray(r.images) ? r.images : [],
  featured: r.featured,
});
const toDetail = (r) => ({ ...toProduct(r), description: r.description });
const toAdminProduct = (r) => ({
  ...toDetail(r),
  active: r.active,
  sort: r.sort,
});
const toOrder = (r, admin = false) => ({
  id: r.id,
  reference: r.reference,
  productId: r.product_id,
  productTitle: r.product_title,
  unitPrice: Number(r.unit_price),
  qty: r.qty,
  subtotal: Number(r.subtotal),
  amount: Number(r.amount),
  customerName: r.customer_name,
  phone: r.phone,
  region: r.region,
  city: r.city,
  address: r.address,
  notes: r.notes,
  status: r.status,
  paidAt: r.paid_at ? new Date(r.paid_at).getTime() : null,
  createdAt: new Date(r.created_at).getTime(),
  ...(admin ? { adminNote: r.admin_note } : {}),
});

// ---- checking what was sent ----
function cleanProduct(b = {}) {
  const title = text(b.title, 120);
  const price = Number(b.price);
  const oldPrice =
    b.oldPrice === "" || b.oldPrice == null ? null : Number(b.oldPrice);
  const stock = b.stock === "" || b.stock == null ? null : Number(b.stock);
  // Only pictures uploaded through this server (Cloudinary) are accepted
  const images = Array.isArray(b.images)
    ? b.images
        .map(String)
        .filter((u) => u.startsWith("https://res.cloudinary.com/"))
        .slice(0, 8)
    : [];

  if (title.length < 3)
    return { error: "Give the product a title (at least 3 characters)." };
  if (!Number.isFinite(price) || price <= 0 || price > 1_000_000)
    return { error: "Enter a price above 0." };
  if (oldPrice !== null && (!Number.isFinite(oldPrice) || oldPrice <= price))
    return { error: "The old price must be higher than the price, or empty." };
  if (
    stock !== null &&
    (!Number.isInteger(stock) || stock < 0 || stock > 100000)
  )
    return { error: "Stock must be a whole number, or empty for unlimited." };

  return {
    value: {
      title,
      summary: text(b.summary, 200),
      description: text(b.description, 4000),
      category: text(b.category, 40),
      price: round2(price),
      oldPrice: oldPrice === null ? null : round2(oldPrice),
      stock,
      images,
      featured: !!b.featured,
      active: b.active !== false,
      sort: Number.isInteger(Number(b.sort)) ? Number(b.sort) : 0,
    },
  };
}

function cleanOrder(b = {}) {
  const v = {
    productId: text(b.productId, 40),
    qty: Number(b.qty),
    name: text(b.name, 80),
    phone: text(b.phone, 10),
    region: text(b.region, 40),
    city: text(b.city, 60),
    address: text(b.address, 250),
    notes: text(b.notes, 300),
  };
  if (!UUID.test(v.productId)) return { error: "Choose a product." };
  if (!Number.isInteger(v.qty) || v.qty < 1 || v.qty > 20)
    return { error: "Choose a quantity from 1 to 20." };
  if (v.name.split(/\s+/).filter(Boolean).length < 2)
    return { error: "Enter your first and last name." };
  if (!/^0\d{9}$/.test(v.phone))
    return { error: "Enter a 10-digit phone number starting with 0." };
  if (v.region.length < 3) return { error: "Choose your region." };
  if (v.city.length < 2) return { error: "Enter your city or town." };
  if (v.address.length < 5)
    return { error: "Add an address or landmark so we can find you." };
  return { value: v };
}

// ---- payment ----
async function verifyWithPaystack(reference) {
  const key = process.env.PAYSTACK_SECRET_KEY; // ADAPT: the name your server already uses for the Paystack secret key
  if (!key) return { ok: false };
  const res = await fetch(
    `https://api.paystack.co/transaction/verify/${encodeURIComponent(reference)}`,
    {
      headers: { Authorization: `Bearer ${key}` },
      signal: AbortSignal.timeout(15_000),
    },
  ).catch(() => null);
  const json = res ? await res.json().catch(() => null) : null;
  if (!res?.ok || !json?.status) return { ok: false };
  return {
    ok: true,
    paid: json.data.status === "success",
    pesewas: Number(json.data.amount),
    currency: json.data.currency,
  };
}

// Turns a verified payment into an order. Safe to call twice: only one call can win.
async function settleOrder(order) {
  const v = await verifyWithPaystack(order.reference);
  if (!v.ok) return "unknown";
  if (!v.paid) return "unpaid";

  if (
    v.pesewas !== Math.round(Number(order.amount) * 100) ||
    (v.currency && v.currency !== "GHS")
  ) {
    await sql`UPDATE product_orders SET status = 'refund_due', paid_at = NOW(), updated_at = NOW(),
              admin_note = ${`Paid ${v.pesewas / 100} ${v.currency || ""}, expected ${order.amount}`}
              WHERE id = ${order.id}::uuid AND status = 'pending_payment'`;
    return "refund_due";
  }

  const [won] =
    await sql`UPDATE product_orders SET status = 'paid', paid_at = NOW(), updated_at = NOW()
                          WHERE id = ${order.id}::uuid AND status = 'pending_payment' RETURNING id`;
  if (!won) return "paid"; // another request settled it first

  const taken = order.product_id
    ? await sql`UPDATE products SET stock = CASE WHEN stock IS NULL THEN NULL ELSE stock - ${order.qty} END, updated_at = NOW()
                WHERE id = ${order.product_id}::uuid AND (stock IS NULL OR stock >= ${order.qty}) RETURNING id`
    : [];
  forget("products:all");
  if (!taken.length) {
    await sql`UPDATE product_orders SET status = 'refund_due', admin_note = 'Paid, but the stock ran out', updated_at = NOW() WHERE id = ${order.id}::uuid`;
    return "refund_due";
  }
  return "paid";
}

const route = (label, handler) => async (req, res) => {
  try {
    await handler(req, res);
  } catch (error) {
    console.error(`[products] ${label} failed:`, error.message);
    if (!res.headersSent)
      res.status(500).json({
        success: false,
        message: "Something went wrong. Please try again.",
      });
  }
};

const signedIn = (req, res) => {
  const { userId } = getAuth(req);
  if (!userId)
    res
      .status(401)
      .json({ success: false, message: "Please sign in to continue." });
  return userId || null;
};

const bad = (res, message, status = 400) =>
  res.status(status).json({ success: false, message });
const lastCheckout = new Map();

async function uniqueSlug(title) {
  const base = slugify(title) || "product";
  for (let i = 0; i < 20; i++) {
    const slug = i === 0 ? base : `${base}-${i + 1}`;
    const [hit] =
      await sql`SELECT id FROM products WHERE slug = ${slug} LIMIT 1`;
    if (!hit) return slug;
  }
  return `${base}-${crypto.randomBytes(3).toString("hex")}`;
}

export function registerMobileProductRoutes(app, { adminGuard } = {}) {
  // ===== Public: everyone sees the same shelf, so it is read once a minute =====
  const shelf = () =>
    memo(
      "products:all",
      60_000,
      () =>
        sql`SELECT * FROM products WHERE active = true ORDER BY featured DESC, sort ASC, created_at DESC LIMIT 200`,
    );

  app.get(
    "/api/mobile/products",
    route("list", async (req, res) => {
      const rows = await shelf();
      res.set("Cache-Control", "public, max-age=60");
      res.json({ success: true, products: rows.map(toProduct) });
    }),
  );

  app.get(
    "/api/mobile/products/:slug",
    route("detail", async (req, res) => {
      const row = (await shelf()).find(
        (r) => r.slug === text(req.params.slug, 140),
      );
      if (!row) return bad(res, "This product is not available.", 404);
      res.set("Cache-Control", "public, max-age=60");
      res.json({ success: true, product: toDetail(row) });
    }),
  );

  // ===== Buyers =====
  // 1. The server prices the order and gives the payment reference
  app.post(
    "/api/mobile/products/checkout",
    route("checkout", async (req, res) => {
      const userId = signedIn(req, res);
      if (!userId) return;
      if (Date.now() - (lastCheckout.get(userId) ?? 0) < 2000)
        return bad(res, "Please wait a moment and try again.", 429);
      lastCheckout.set(userId, Date.now());

      const { error, value: v } = cleanOrder(req.body);
      if (error) return bad(res, error);

      const [open] = await sql`SELECT COUNT(*)::int AS n FROM product_orders
                             WHERE clerk_user_id = ${userId} AND status = 'pending_payment' AND created_at > NOW() - INTERVAL '1 hour'`;
      if (open.n >= 10)
        return bad(
          res,
          "You have too many unpaid orders. Please try again later.",
          429,
        );

      const [p] =
        await sql`SELECT id, title, price, stock FROM products WHERE id = ${v.productId}::uuid AND active = true LIMIT 1`;
      if (!p) return bad(res, "This product is no longer available.", 404);
      if (p.stock !== null && p.stock < v.qty)
        return bad(
          res,
          p.stock > 0 ? `Only ${p.stock} left.` : "This product is sold out.",
          409,
        );

      const { subtotal, amount } = totalFor(Number(p.price), v.qty);
      const reference = `ECP${Date.now().toString(36).toUpperCase()}${crypto.randomBytes(3).toString("hex").toUpperCase()}`;

      await sql`INSERT INTO product_orders (reference, clerk_user_id, product_id, product_title, unit_price, qty, subtotal, amount, customer_name, phone, region, city, address, notes)
              VALUES (${reference}, ${userId}, ${p.id}::uuid, ${p.title}, ${Number(p.price)}, ${v.qty}, ${subtotal}, ${amount}, ${v.name}, ${v.phone}, ${v.region}, ${v.city}, ${v.address}, ${v.notes})`;
      res.json({ success: true, reference, amount, subtotal });
    }),
  );

  // 2. After Paystack: verify the payment and finish the order
  app.post(
    "/api/mobile/products/confirm",
    route("confirm", async (req, res) => {
      const userId = signedIn(req, res);
      if (!userId) return;
      const reference = text(req.body?.reference, 60);

      const [order] =
        await sql`SELECT * FROM product_orders WHERE reference = ${reference} AND clerk_user_id = ${userId} LIMIT 1`;
      if (!order) return bad(res, "Order not found.", 404);

      let row = order;
      if (order.status === "pending_payment") {
        const state = await settleOrder(order);
        if (state === "unpaid" || state === "unknown")
          return res.json({
            success: false,
            status: "pending",
            message: "We have not received the payment yet.",
          });
        [row] =
          await sql`SELECT * FROM product_orders WHERE id = ${order.id}::uuid`;
      }
      res.json({ success: true, status: row.status, order: toOrder(row) });
    }),
  );

  // Finishes payments that were made but never confirmed (a closed tab, a lost connection)
  app.post(
    "/api/mobile/products/reconcile",
    route("reconcile", async (req, res) => {
      const userId = signedIn(req, res);
      if (!userId) return;
      const open =
        await sql`SELECT * FROM product_orders WHERE clerk_user_id = ${userId} AND status = 'pending_payment'
                           AND created_at > NOW() - INTERVAL '48 hours' ORDER BY created_at DESC LIMIT 5`;
      let settled = 0;
      for (const o of open) if ((await settleOrder(o)) !== "unpaid") settled++;
      res.json({ success: true, settled });
    }),
  );

  app.get(
    "/api/mobile/product-orders",
    route("mine", async (req, res) => {
      const userId = signedIn(req, res);
      if (!userId) return;
      const rows =
        await sql`SELECT * FROM product_orders WHERE clerk_user_id = ${userId} AND status <> 'pending_payment' ORDER BY created_at DESC LIMIT 50`;
      res.json({ success: true, orders: rows.map((r) => toOrder(r)) });
    }),
  );

  // ===== Admin (ADMIN_EMAILS): the website hides these screens, and the server refuses everyone else too =====
  if (!adminGuard) return;

  app.get("/api/internal/products/admin-check", adminGuard, (req, res) =>
    res.json({ success: true }),
  );

  app.get(
    "/api/internal/products",
    adminGuard,
    route("admin list", async (req, res) => {
      const rows =
        await sql`SELECT * FROM products ORDER BY active DESC, featured DESC, sort ASC, created_at DESC LIMIT 500`;
      res.json({ success: true, products: rows.map(toAdminProduct) });
    }),
  );

  app.post(
    "/api/internal/products",
    adminGuard,
    route("admin create", async (req, res) => {
      const { error, value: v } = cleanProduct(req.body);
      if (error) return bad(res, error);
      const slug = await uniqueSlug(v.title);
      const [row] =
        await sql`INSERT INTO products (slug, title, summary, description, category, price, old_price, stock, images, featured, active, sort)
      VALUES (${slug}, ${v.title}, ${v.summary}, ${v.description}, ${v.category}, ${v.price}, ${v.oldPrice}, ${v.stock}, ${JSON.stringify(v.images)}::jsonb, ${v.featured}, ${v.active}, ${v.sort})
      RETURNING *`;
      forget("products:all");
      res.json({ success: true, product: toAdminProduct(row) });
    }),
  );

  app.put(
    "/api/internal/products/:id",
    adminGuard,
    route("admin update", async (req, res) => {
      if (!UUID.test(req.params.id)) return bad(res, "Unknown product.");
      const { error, value: v } = cleanProduct(req.body);
      if (error) return bad(res, error);
      const [row] =
        await sql`UPDATE products SET title = ${v.title}, summary = ${v.summary}, description = ${v.description}, category = ${v.category},
      price = ${v.price}, old_price = ${v.oldPrice}, stock = ${v.stock}, images = ${JSON.stringify(v.images)}::jsonb,
      featured = ${v.featured}, active = ${v.active}, sort = ${v.sort}, updated_at = NOW()
      WHERE id = ${req.params.id}::uuid RETURNING *`;
      if (!row) return bad(res, "Product not found.", 404);
      forget("products:all");
      res.json({ success: true, product: toAdminProduct(row) });
    }),
  );

  // A product that has orders is hidden, never erased, so the order history stays complete
  app.delete(
    "/api/internal/products/:id",
    adminGuard,
    route("admin delete", async (req, res) => {
      if (!UUID.test(req.params.id)) return bad(res, "Unknown product.");
      const [used] =
        await sql`SELECT 1 AS x FROM product_orders WHERE product_id = ${req.params.id}::uuid LIMIT 1`;
      if (used) {
        await sql`UPDATE products SET active = false, featured = false, updated_at = NOW() WHERE id = ${req.params.id}::uuid`;
      } else {
        await sql`DELETE FROM products WHERE id = ${req.params.id}::uuid`;
      }
      forget("products:all");
      res.json({ success: true, archived: !!used });
    }),
  );

app.post(
    "/api/internal/products/images",
    adminGuard,
    (req, res, next) => {
      upload.array("images", 6)(req, res, (err) => {
        if (err) {
          return bad(
            res,
            err.code === "LIMIT_FILE_SIZE"
              ? "Each picture must be 8 MB or smaller."
              : err.message === "Choose JPG, PNG or WebP pictures."
                ? err.message
                : "Could not read the pictures.",
          );
        }

        next();
      });
  },
    
   route("admin images", async (req, res) => {
  if (!cloudinary.config().cloud_name) return bad(res, "Cloudinary is not set up on the server.", 500);

  const files = req.files ?? [];
  if (!files.length) {
    const rejected = req.rejectedFiles ?? [];
    console.warn("[products] no usable picture. Rejected:", rejected.join(", ") || "none, no file arrived", "| content-type:", req.headers["content-type"]);
    return bad(
      res,
      rejected.length
        ? `This kind of file is not supported: ${rejected.join(", ")}. Use JPG, PNG or WebP pictures.`
        : "No picture arrived. Please choose the picture again.",
    );
  }

  const urls = [];
  for (const f of files) {
    try {
      urls.push((await toCloudinary(f.buffer)).secure_url);
    } catch (error) {
      console.error("[products] Cloudinary upload failed:", f.originalname, error.message);
      return bad(res, `Could not upload ${f.originalname}: ${error.message}`);
    }
  }
  res.json({ success: true, urls });
}),
  );

  app.get(
    "/api/internal/product-orders",
    adminGuard,
    route("admin orders", async (req, res) => {
      const status = STATUSES.includes(String(req.query.status))
        ? String(req.query.status)
        : "all";
      const rows =
        await sql`SELECT * FROM product_orders WHERE status <> 'pending_payment' AND (${status} = 'all' OR status = ${status})
                           ORDER BY created_at DESC LIMIT 200`;
      res.json({ success: true, orders: rows.map((r) => toOrder(r, true)) });
    }),
  );

  app.put(
    "/api/internal/product-orders/:id",
    adminGuard,
    route("admin order update", async (req, res) => {
      if (!UUID.test(req.params.id)) return bad(res, "Unknown order.");
      const status = String(req.body?.status || "");
      if (!STATUSES.includes(status)) return bad(res, "Unknown status.");
      const note =
        req.body?.adminNote === undefined
          ? null
          : text(req.body.adminNote, 300);

      const [old] =
        await sql`SELECT * FROM product_orders WHERE id = ${req.params.id}::uuid AND status <> 'pending_payment' LIMIT 1`;
      if (!old) return bad(res, "Order not found.", 404);

      const [row] =
        await sql`UPDATE product_orders SET status = ${status}, admin_note = COALESCE(${note}, admin_note), updated_at = NOW()
                            WHERE id = ${req.params.id}::uuid RETURNING *`;
      // A cancelled order puts its items back on the shelf
      if (
        status === "cancelled" &&
        !["cancelled", "refund_due"].includes(old.status) &&
        old.product_id
      ) {
        await sql`UPDATE products SET stock = stock + ${old.qty}, updated_at = NOW() WHERE id = ${old.product_id}::uuid AND stock IS NOT NULL`;
        forget("products:all");
      }
      res.json({ success: true, order: toOrder(row, true) });
    }),
  );
}
