import crypto from "node:crypto";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { getAuth } from "@clerk/express";
import { v2 as cloudinary } from "cloudinary";
import multer from "multer";
import sql from "./db.js";
import { forget, memo } from "./memo.js";

const FEE_RATE = 0.0195; // the same payment fee as bundles and products
const MAX_DOWNLOADS = 20; // per purchase
const LINK_MS = 5 * 60_000; // a download link lives for 5 minutes
const MAX_MB = Number(process.env.EBOOK_MAX_MB) || 10; // Cloudinary's free plan allows 10 MB a file
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PHONE = /^0\d{9}$/;
const KINDS = ["ebook", "notes", "guide", "other"];
const SELLER_STATUSES = ["new", "reviewing", "approved", "rejected", "listed"];
const FORMATS = {
  pdf: "application/pdf",
  epub: "application/epub+zip",
  doc: "application/msword",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ppt: "application/vnd.ms-powerpoint",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  txt: "text/plain; charset=utf-8",
  zip: "application/zip",
};

const round2 = (n) => Math.round(n * 100) / 100;
const text = (v, max) =>
  String(v ?? "")
    .trim()
    .slice(0, max);
const ms = (d) => (d ? new Date(d).getTime() : null);
const bad = (res, message, status = 400) =>
  res.status(status).json({ success: false, message });
const slugify = (s) =>
  String(s)
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^\w\s-]/g, "")
    .trim()
    .replace(/[\s_-]+/g, "-")
    .slice(0, 60);
const makeRef = (prefix) =>
  `${prefix}${Date.now().toString(36).toUpperCase()}${crypto.randomBytes(3).toString("hex").toUpperCase()}`;
// The website uses this same expression, so both sides agree to the pesewa
const totalFor = (unit) =>
  Math.round(round2(unit) * (1 + FEE_RATE) * 100) / 100;

const route = (label, handler) => async (req, res) => {
  try {
    await handler(req, res);
  } catch (error) {
    console.error(`[ebooks] ${label} failed:`, error.message);
    if (!res.headersSent)
      res
        .status(500)
        .json({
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

// ---- uploads ----
const once = (mw, field, limitMb) => (req, res, next) =>
  mw.single(field)(req, res, (err) =>
    err
      ? bad(
          res,
          err.code === "LIMIT_FILE_SIZE"
            ? `That file is too large (the limit is ${limitMb} MB).`
            : "Could not read the file.",
        )
      : next(),
  );
const fileUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_MB * 1024 * 1024, files: 1 },
});
const coverUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 8 * 1024 * 1024, files: 1 },
  fileFilter: (req, f, cb) =>
    cb(null, /^image\/(jpeg|png|webp)$/.test(f.mimetype)),
});

const sendCover = (buffer) =>
  new Promise((resolve, reject) =>
    cloudinary.uploader
      .upload_stream(
        {
          folder: "ecodata/ebook-covers",
          resource_type: "image",
          transformation: [
            { width: 1200, height: 1800, crop: "limit" },
            { quality: "auto", fetch_format: "auto" },
          ],
        },
        (e, r) => (e ? reject(e) : resolve(r)),
      )
      .end(buffer),
  );

// The file itself is stored as an authenticated (private) file: it has no public link
const sendFile = (buffer, ext) =>
  new Promise((resolve, reject) =>
    cloudinary.uploader
      .upload_stream(
        {
          resource_type: "raw",
          type: "authenticated",
          public_id: `ecodata/ebooks/${crypto.randomUUID()}.${ext}`,
          use_filename: false,
          unique_filename: false,
          overwrite: false,
        },
        (e, r) => (e ? reject(e) : resolve(r)),
      )
      .end(buffer),
  );
const removeFile = (publicId) =>
  cloudinary.uploader
    .destroy(publicId, { resource_type: "raw", type: "authenticated" })
    .catch(() => {});

const looksRight = (ext, b) =>
  ext === "pdf"
    ? b.subarray(0, 5).toString() === "%PDF-"
    : ["epub", "docx", "pptx", "zip"].includes(ext)
      ? b[0] === 0x50 && b[1] === 0x4b
      : true;

// ---- short-lived download links, signed so they cannot be guessed or changed ----
const secret = () => process.env.EBOOK_LINK_SECRET || "";
const sign = (body) =>
  crypto.createHmac("sha256", secret()).update(body).digest("base64url");
const makeToken = (payload) => {
  const body = Buffer.from(
    JSON.stringify({ ...payload, x: Date.now() + LINK_MS }),
  ).toString("base64url");
  return `${body}.${sign(body)}`;
};
function readToken(token) {
  const [body, sig] = String(token).split(".");
  if (!body || !sig || !secret()) return null;
  const a = Buffer.from(sig);
  const b = Buffer.from(sign(body));
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const p = JSON.parse(Buffer.from(body, "base64url").toString());
    return p.x > Date.now() ? p : null;
  } catch {
    return null;
  }
}

// Fetches the private file from Cloudinary and passes it on to the buyer
async function streamFile(res, ebook) {
  const url = cloudinary.utils.private_download_url(ebook.file_public_id, "", {
    resource_type: "raw",
    type: "authenticated",
    expires_at: Math.floor(Date.now() / 1000) + 120,
  });
  const up = await fetch(url, { signal: AbortSignal.timeout(60_000) });
  if (!up.ok || !up.body) throw new Error(`storage answered ${up.status}`);

  const name = `${
    String(ebook.title)
      .replace(/[\\/:*?"<>|]+/g, " ")
      .trim()
      .slice(0, 100) || "ebook"
  }.${ebook.file_format}`;
  res.status(200);
  res.set({
    "Content-Type": FORMATS[ebook.file_format] || "application/octet-stream",
    "Content-Disposition": `attachment; filename="${name.replace(/[^\x20-\x7E]/g, "_").replace(/["\\]/g, "_")}"; filename*=UTF-8''${encodeURIComponent(name)}`,
    "Cache-Control": "private, no-store",
    "X-Content-Type-Options": "nosniff",
  });
  const len = up.headers.get("content-length");
  if (len) res.set("Content-Length", len);
  await pipeline(Readable.fromWeb(up.body), res);
}

// ---- shapes sent to the website ----
const toEbook = (r) => ({
  id: r.id,
  slug: r.slug,
  title: r.title,
  author: r.author,
  kind: r.kind,
  category: r.category,
  summary: r.summary,
  price: Number(r.price),
  oldPrice: r.old_price == null ? null : Number(r.old_price),
  cover: r.cover_url,
  format: r.file_format,
  sizeBytes: Number(r.file_bytes) || 0,
  pages: r.pages,
  featured: r.featured,
});
const toDetail = (r) => ({ ...toEbook(r), description: r.description });
const toAdminEbook = (r) => ({
  ...toDetail(r),
  active: r.active,
  sort: r.sort,
  sellerName: r.seller_name,
  fileName: r.file_name,
  sales: r.sales ?? 0,
});
const toAffiliate = (r) => ({
  id: r.id,
  title: r.title,
  merchant: r.merchant,
  summary: r.summary,
  priceText: r.price_text,
  category: r.category,
  cover: r.cover_url,
  featured: r.featured,
});
const toAdminAffiliate = (r) => ({
  ...toAffiliate(r),
  url: r.url,
  clicks: r.clicks,
  active: r.active,
  sort: r.sort,
});
const toSeller = (r) => ({
  id: r.id,
  reference: r.reference,
  sellerName: r.seller_name,
  phone: r.phone,
  title: r.title,
  kind: r.kind,
  description: r.description,
  expectedPrice: r.expected_price == null ? null : Number(r.expected_price),
  sampleLink: r.sample_link,
  userEmail: r.user_email ?? "",
  status: r.status,
  adminNote: r.admin_note,
  createdAt: ms(r.created_at),
});
const toSale = (r) => ({
  id: r.id,
  reference: r.reference,
  title: r.ebook_title,
  amount: Number(r.amount),
  status: r.status,
  downloads: r.download_count,
  buyerEmail: r.user_email ?? "",
  buyerName: r.user_name ?? "",
  adminNote: r.admin_note,
  createdAt: ms(r.created_at),
});

// ---- checking what was sent ----
function cleanEbook(b = {}, needFile) {
  const title = text(b.title, 140);
  const price = Number(b.price);
  const oldPrice =
    b.oldPrice === "" || b.oldPrice == null ? null : Number(b.oldPrice);
  const pages = b.pages === "" || b.pages == null ? null : Number(b.pages);
  const cover = text(b.cover, 400);

  if (title.length < 3)
    return { error: "Give the e-book a title (at least 3 characters)." };
  if (!Number.isFinite(price) || price <= 0 || price > 100000)
    return { error: "Enter a price above 0." };
  if (oldPrice !== null && (!Number.isFinite(oldPrice) || oldPrice <= price))
    return { error: "The old price must be higher than the price, or empty." };
  if (pages !== null && (!Number.isInteger(pages) || pages < 1 || pages > 5000))
    return { error: "Pages must be a whole number, or empty." };
  if (cover && !cover.startsWith("https://res.cloudinary.com/"))
    return { error: "Upload the cover picture again." };

  let file = null;
  if (b.file && typeof b.file === "object") {
    const publicId = text(b.file.publicId, 200);
    const format = text(b.file.format, 8).toLowerCase();
    if (!publicId.startsWith("ecodata/ebooks/") || !FORMATS[format])
      return { error: "The uploaded file is not valid. Upload it again." };
    file = {
      publicId,
      format,
      bytes: Number(b.file.bytes) || 0,
      name: text(b.file.name, 200),
    };
  }
  if (needFile && !file)
    return { error: "Upload the file buyers will download." };

  return {
    value: {
      title,
      author: text(b.author, 100),
      kind: KINDS.includes(b.kind) ? b.kind : "ebook",
      category: text(b.category, 40),
      summary: text(b.summary, 200),
      description: text(b.description, 4000),
      price: round2(price),
      oldPrice: oldPrice === null ? null : round2(oldPrice),
      pages,
      cover,
      sellerName: text(b.sellerName, 80),
      featured: !!b.featured,
      active: b.active !== false,
      file,
    },
  };
}

function cleanAffiliate(b = {}) {
  const url = text(b.url, 500);
  let https = false;
  try {
    https = new URL(url).protocol === "https:";
  } catch {}
  const cover = text(b.cover, 400);
  if (text(b.title, 140).length < 3)
    return { error: "Give the offer a title (at least 3 characters)." };
  if (!https) return { error: "The link must start with https://" };
  if (!cover.startsWith("https://res.cloudinary.com/"))
    return { error: "Upload a cover picture for the offer." };
  return {
    value: {
      title: text(b.title, 140),
      merchant: text(b.merchant, 60),
      summary: text(b.summary, 200),
      priceText: text(b.priceText, 40),
      category: text(b.category, 40),
      url,
      cover,
      featured: !!b.featured,
      active: b.active !== false,
    },
  };
}

function cleanSeller(b = {}) {
  const price =
    b.expectedPrice === "" || b.expectedPrice == null
      ? null
      : Number(b.expectedPrice);
  const v = {
    name: text(b.name, 80),
    phone: text(b.phone, 10),
    title: text(b.title, 140),
    kind: KINDS.includes(b.kind) ? b.kind : "",
    description: text(b.description, 800),
    sampleLink: text(b.sampleLink, 300),
    price,
  };
  if (v.name.length < 3) return { error: "Enter your name." };
  if (!PHONE.test(v.phone))
    return { error: "Enter a 10-digit phone number starting with 0." };
  if (v.title.length < 3)
    return { error: "Enter the title of what you want to sell." };
  if (!v.kind) return { error: "Choose the type." };
  if (v.description.length < 20)
    return { error: "Describe it (at least 20 characters)." };
  if (
    price !== null &&
    (!Number.isFinite(price) || price <= 0 || price > 100000)
  )
    return { error: "Enter a price above 0, or leave it empty." };
  if (b.rights !== true)
    return {
      error:
        "Please confirm it is your own work, or that you have the right to sell it.",
    };
  return { value: v };
}

// ---- payment ----
async function verifyWithPaystack(reference) {
  const key = process.env.PAYSTACK_SECRET_KEY; // the same key name as in mobileProducts.js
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

// Turns a verified payment into a paid order. Safe to call twice: only one call can win.
async function settleOrder(order) {
  const v = await verifyWithPaystack(order.reference);
  if (!v.ok) return "unknown";
  if (!v.paid) return "unpaid";

  if (
    v.pesewas !== Math.round(Number(order.amount) * 100) ||
    (v.currency && v.currency !== "GHS")
  ) {
    await sql`UPDATE ebook_orders SET status = 'refund_due', paid_at = NOW(), updated_at = NOW(),
              admin_note = ${`Paid ${v.pesewas / 100} ${v.currency || ""}, expected ${order.amount}`}
              WHERE id = ${order.id}::uuid AND status = 'pending_payment'`;
    return "refund_due";
  }
  try {
    await sql`UPDATE ebook_orders SET status = 'paid', paid_at = NOW(), updated_at = NOW() WHERE id = ${order.id}::uuid AND status = 'pending_payment'`;
    return "paid";
  } catch (error) {
    if (error.code === "23505") {
      // the buyer had already paid for this e-book once, so this second payment is returned
      await sql`UPDATE ebook_orders SET status = 'refund_due', paid_at = NOW(), updated_at = NOW(), admin_note = 'Paid twice for the same e-book'
                WHERE id = ${order.id}::uuid AND status = 'pending_payment'`;
      return "refund_due";
    }
    throw error;
  }
}

async function uniqueSlug(title) {
  const base = slugify(title) || "ebook";
  for (let i = 0; i < 20; i++) {
    const slug = i === 0 ? base : `${base}-${i + 1}`;
    const [hit] = await sql`SELECT id FROM ebooks WHERE slug = ${slug} LIMIT 1`;
    if (!hit) return slug;
  }
  return `${base}-${crypto.randomBytes(3).toString("hex")}`;
}

const lastCheckout = new Map();

export function registerEbookRoutes(app, { adminGuard } = {}) {
  // ===== Public: everyone sees the same shelf, so it is read once a minute =====
  const shelf = () =>
    memo("ebooks:shelf", 60_000, async () => {
      const [ebooks, affiliates] = await Promise.all([
        sql`SELECT * FROM ebooks WHERE active = true ORDER BY featured DESC, sort ASC, created_at DESC LIMIT 300`,
        sql`SELECT * FROM affiliate_links WHERE active = true ORDER BY featured DESC, sort ASC, created_at DESC LIMIT 100`,
      ]);
      return { ebooks, affiliates };
    });

  app.get(
    "/api/mobile/ebooks",
    route("shelf", async (req, res) => {
      const { ebooks, affiliates } = await shelf();
      res.set("Cache-Control", "public, max-age=60");
      res.json({
        success: true,
        ebooks: ebooks.map(toEbook),
        affiliates: affiliates.map(toAffiliate),
      });
    }),
  );

  app.get(
    "/api/mobile/ebooks/:slug",
    route("detail", async (req, res) => {
      const { ebooks } = await shelf();
      const row = ebooks.find((r) => r.slug === text(req.params.slug, 140));
      if (!row) return bad(res, "This e-book is not available.", 404);
      res.set("Cache-Control", "public, max-age=60");
      res.json({ success: true, ebook: toDetail(row) });
    }),
  );

  // An affiliate click: counted here, then the visitor goes on to the partner's page
  app.get(
    "/api/mobile/affiliates/:id/go",
    route("affiliate click", async (req, res) => {
      if (!UUID.test(req.params.id))
        return res.status(404).type("text").send("Not found");
      const [row] =
        await sql`UPDATE affiliate_links SET clicks = clicks + 1 WHERE id = ${req.params.id}::uuid AND active = true RETURNING url`;
      if (!row)
        return res
          .status(404)
          .type("text")
          .send("This offer is no longer available.");
      res.set({ "Cache-Control": "no-store", "X-Robots-Tag": "noindex" });
      res.redirect(302, row.url);
    }),
  );

  // ===== Buyers =====
  // 1. The server prices the order and gives the payment reference
  app.post(
    "/api/mobile/ebooks/checkout",
    route("checkout", async (req, res) => {
      const userId = signedIn(req, res);
      if (!userId) return;
      if (Date.now() - (lastCheckout.get(userId) ?? 0) < 2000)
        return bad(res, "Please wait a moment and try again.", 429);
      lastCheckout.set(userId, Date.now());

      const id = text(req.body?.ebookId, 40);
      if (!UUID.test(id)) return bad(res, "Choose an e-book.");

      const [e] =
        await sql`SELECT id, title, price FROM ebooks WHERE id = ${id}::uuid AND active = true LIMIT 1`;
      if (!e) return bad(res, "This e-book is no longer available.", 404);

      const [owned] =
        await sql`SELECT 1 AS x FROM ebook_orders WHERE clerk_user_id = ${userId} AND ebook_id = ${id}::uuid AND status = 'paid' LIMIT 1`;
      if (owned)
        return bad(
          res,
          "You already own this e-book. Find it in My library.",
          409,
        );

      const [open] =
        await sql`SELECT COUNT(*)::int AS n FROM ebook_orders WHERE clerk_user_id = ${userId} AND status = 'pending_payment' AND created_at > NOW() - INTERVAL '1 hour'`;
      if (open.n >= 10)
        return bad(
          res,
          "You have too many unpaid orders. Please try again later.",
          429,
        );

      const amount = totalFor(Number(e.price));
      const reference = makeRef("ECB");
      await sql`INSERT INTO ebook_orders (reference, clerk_user_id, ebook_id, ebook_title, unit_price, amount)
              VALUES (${reference}, ${userId}, ${e.id}::uuid, ${e.title}, ${Number(e.price)}, ${amount})`;
      res.json({ success: true, reference, amount });
    }),
  );

  // 2. After Paystack: verify the payment
  app.post(
    "/api/mobile/ebooks/confirm",
    route("confirm", async (req, res) => {
      const userId = signedIn(req, res);
      if (!userId) return;
      const [order] =
        await sql`SELECT * FROM ebook_orders WHERE reference = ${text(req.body?.reference, 60)} AND clerk_user_id = ${userId} LIMIT 1`;
      if (!order) return bad(res, "Order not found.", 404);

      let status = order.status;
      if (status === "pending_payment") {
        const state = await settleOrder(order);
        if (state === "unpaid" || state === "unknown")
          return res.json({
            success: false,
            status: "pending",
            message: "We have not received the payment yet.",
          });
        status = state;
      }
      res.json({ success: true, status, ebookId: order.ebook_id });
    }),
  );

  // Finishes payments that were made but never confirmed
  app.post(
    "/api/mobile/ebooks/reconcile",
    route("reconcile", async (req, res) => {
      const userId = signedIn(req, res);
      if (!userId) return;
      const open =
        await sql`SELECT * FROM ebook_orders WHERE clerk_user_id = ${userId} AND status = 'pending_payment'
                           AND created_at > NOW() - INTERVAL '48 hours' ORDER BY created_at DESC LIMIT 5`;
      let settled = 0;
      for (const o of open) if ((await settleOrder(o)) !== "unpaid") settled++;
      res.json({ success: true, settled });
    }),
  );

  // My library: everything I have bought
  app.get(
    "/api/mobile/ebook-library",
    route("library", async (req, res) => {
      const userId = signedIn(req, res);
      if (!userId) return;
      const rows = await sql`
      SELECT o.id AS order_id, o.created_at, o.download_count,
             e.id AS ebook_id, e.slug, e.title, e.author, e.cover_url, e.file_format, e.file_bytes
      FROM ebook_orders o JOIN ebooks e ON e.id = o.ebook_id
      WHERE o.clerk_user_id = ${userId} AND o.status = 'paid'
      ORDER BY o.created_at DESC LIMIT 200`;
      res.json({
        success: true,
        items: rows.map((r) => ({
          orderId: r.order_id,
          ebookId: r.ebook_id,
          slug: r.slug,
          title: r.title,
          author: r.author,
          cover: r.cover_url,
          format: r.file_format,
          sizeBytes: Number(r.file_bytes) || 0,
          boughtAt: ms(r.created_at),
          downloads: r.download_count,
          downloadsLeft: Math.max(MAX_DOWNLOADS - r.download_count, 0),
        })),
      });
    }),
  );

  // 3. A download link, only for someone who paid
  app.post(
    "/api/mobile/ebooks/:id/download-link",
    route("download link", async (req, res) => {
      const userId = signedIn(req, res);
      if (!userId) return;
      if (!secret())
        return bad(
          res,
          "Downloads are not set up yet. Please contact us.",
          503,
        );
      if (!UUID.test(req.params.id)) return bad(res, "Unknown e-book.");

      const [row] =
        await sql`SELECT id AS order_id, download_count FROM ebook_orders
                            WHERE clerk_user_id = ${userId} AND ebook_id = ${req.params.id}::uuid AND status = 'paid' LIMIT 1`;
      if (!row) return bad(res, "Buy this e-book to download it.", 403);
      if (row.download_count >= MAX_DOWNLOADS)
        return bad(
          res,
          "You have reached the download limit for this e-book. Contact us and we will help.",
          403,
        );

      res.json({
        success: true,
        path: `/api/mobile/ebooks/file/${makeToken({ o: row.order_id, e: req.params.id })}`,
      });
    }),
  );

  // The file itself. The signed link is the only key, and it expires after 5 minutes.
  app.get("/api/mobile/ebooks/file/:token", async (req, res) => {
    const t = readToken(req.params.token);
    if (!t)
      return res
        .status(403)
        .type("text")
        .send(
          "This download link has expired. Go back and press Download again.",
        );

    let counted = false;
    try {
      if (!t.a) {
        const [taken] =
          await sql`UPDATE ebook_orders SET download_count = download_count + 1, last_download_at = NOW()
                                  WHERE id = ${t.o}::uuid AND ebook_id = ${t.e}::uuid AND status = 'paid' AND download_count < ${MAX_DOWNLOADS} RETURNING id`;
        if (!taken)
          return res
            .status(403)
            .type("text")
            .send("This download is not available.");
        counted = true;
      }
      const [ebook] =
        await sql`SELECT * FROM ebooks WHERE id = ${t.e}::uuid LIMIT 1`;
      if (!ebook?.file_public_id)
        return res.status(404).type("text").send("The file is missing.");
      await streamFile(res, ebook);
    } catch (error) {
      console.error("[ebooks] download failed:", error.message);
      if (counted)
        await sql`UPDATE ebook_orders SET download_count = GREATEST(download_count - 1, 0) WHERE id = ${t.o}::uuid`.catch(
          () => {},
        );
      if (!res.headersSent)
        res
          .status(502)
          .type("text")
          .send("We could not fetch the file right now. Please try again.");
      else res.destroy();
    }
  });

  // ===== People who want to sell an e-book =====
  app.post(
    "/api/mobile/ebook-sellers",
    route("seller request", async (req, res) => {
      const userId = signedIn(req, res);
      if (!userId) return;
      const { error, value: v } = cleanSeller(req.body);
      if (error) return bad(res, error);

      const [today] =
        await sql`SELECT COUNT(*)::int AS n FROM ebook_seller_requests WHERE clerk_user_id = ${userId} AND created_at > NOW() - INTERVAL '24 hours'`;
      if (today.n >= 3)
        return bad(
          res,
          "You have sent several requests today. We will contact you about them first.",
          429,
        );

      const reference = makeRef("EB");
      await sql`INSERT INTO ebook_seller_requests (reference, clerk_user_id, seller_name, phone, title, kind, description, expected_price, sample_link)
              VALUES (${reference}, ${userId}, ${v.name}, ${v.phone}, ${v.title}, ${v.kind}, ${v.description}, ${v.price}, ${v.sampleLink})`;
      res.json({ success: true, reference });
    }),
  );

  // ===== Admin only (ADMIN_EMAILS). The website hides these screens, and the server refuses everyone else too. =====
  if (!adminGuard) return;

  app.post(
    "/api/internal/ebooks/cover",
    adminGuard,
    once(coverUpload, "cover", 8),
    route("cover", async (req, res) => {
      if (!req.file) return bad(res, "Choose a JPG, PNG or WebP picture.");
      if (!cloudinary.config().cloud_name)
        return bad(res, "Cloudinary is not set up on the server.", 500);
      res.json({
        success: true,
        url: (await sendCover(req.file.buffer)).secure_url,
      });
    }),
  );

  app.post(
    "/api/internal/ebooks/file",
    adminGuard,
    once(fileUpload, "file", MAX_MB),
    route("file", async (req, res) => {
      const f = req.file;
      if (!f) return bad(res, "Choose a file.");
      const ext = String(f.originalname.split(".").pop() || "").toLowerCase();
      if (!FORMATS[ext])
        return bad(
          res,
          `This file type is not supported. Use ${Object.keys(FORMATS).join(", ")}.`,
        );
      if (!looksRight(ext, f.buffer))
        return bad(res, `This does not look like a real .${ext} file.`);
      if (!cloudinary.config().cloud_name)
        return bad(res, "Cloudinary is not set up on the server.", 500);
      const r = await sendFile(f.buffer, ext);
      res.json({
        success: true,
        file: {
          publicId: r.public_id,
          name: f.originalname,
          format: ext,
          bytes: f.size,
        },
      });
    }),
  );

  app.get(
    "/api/internal/ebooks",
    adminGuard,
    route("admin list", async (req, res) => {
      const rows =
        await sql`SELECT e.*, (SELECT COUNT(*)::int FROM ebook_orders o WHERE o.ebook_id = e.id AND o.status = 'paid') AS sales
                           FROM ebooks e ORDER BY e.active DESC, e.featured DESC, e.sort ASC, e.created_at DESC LIMIT 500`;
      res.json({ success: true, ebooks: rows.map(toAdminEbook) });
    }),
  );

  app.post(
    "/api/internal/ebooks",
    adminGuard,
    route("admin create", async (req, res) => {
      const { error, value: v } = cleanEbook(req.body, true);
      if (error) return bad(res, error);
      const slug = await uniqueSlug(v.title);
      const [row] =
        await sql`INSERT INTO ebooks (slug, title, author, kind, category, summary, description, price, old_price, pages, cover_url,
                              file_public_id, file_name, file_format, file_bytes, seller_name, featured, active)
      VALUES (${slug}, ${v.title}, ${v.author}, ${v.kind}, ${v.category}, ${v.summary}, ${v.description}, ${v.price}, ${v.oldPrice}, ${v.pages}, ${v.cover},
              ${v.file.publicId}, ${v.file.name}, ${v.file.format}, ${v.file.bytes}, ${v.sellerName}, ${v.featured}, ${v.active})
      RETURNING *`;
      forget("ebooks:shelf");
      res.json({ success: true, ebook: toAdminEbook(row) });
    }),
  );

  app.put(
    "/api/internal/ebooks/:id",
    adminGuard,
    route("admin update", async (req, res) => {
      if (!UUID.test(req.params.id)) return bad(res, "Unknown e-book.");
      const { error, value: v } = cleanEbook(req.body, false);
      if (error) return bad(res, error);
      const [old] =
        await sql`SELECT file_public_id FROM ebooks WHERE id = ${req.params.id}::uuid LIMIT 1`;
      if (!old) return bad(res, "E-book not found.", 404);

      const f = v.file;
      const [row] =
        await sql`UPDATE ebooks SET title = ${v.title}, author = ${v.author}, kind = ${v.kind}, category = ${v.category}, summary = ${v.summary},
      description = ${v.description}, price = ${v.price}, old_price = ${v.oldPrice}, pages = ${v.pages}, cover_url = ${v.cover},
      file_public_id = COALESCE(${f?.publicId ?? null}, file_public_id), file_name = COALESCE(${f?.name ?? null}, file_name),
      file_format = COALESCE(${f?.format ?? null}, file_format), file_bytes = COALESCE(${f?.bytes ?? null}, file_bytes),
      seller_name = ${v.sellerName}, featured = ${v.featured}, active = ${v.active}, updated_at = NOW()
      WHERE id = ${req.params.id}::uuid RETURNING *`;
      if (f && old.file_public_id && old.file_public_id !== f.publicId)
        removeFile(old.file_public_id); // buyers now get the new file
      forget("ebooks:shelf");
      res.json({ success: true, ebook: toAdminEbook(row) });
    }),
  );

  // An e-book that has been bought is hidden, never erased, so buyers keep their copy
  app.delete(
    "/api/internal/ebooks/:id",
    adminGuard,
    route("admin delete", async (req, res) => {
      if (!UUID.test(req.params.id)) return bad(res, "Unknown e-book.");
      const [used] =
        await sql`SELECT 1 AS x FROM ebook_orders WHERE ebook_id = ${req.params.id}::uuid LIMIT 1`;
      if (used) {
        await sql`UPDATE ebooks SET active = false, featured = false, updated_at = NOW() WHERE id = ${req.params.id}::uuid`;
      } else {
        const [gone] =
          await sql`DELETE FROM ebooks WHERE id = ${req.params.id}::uuid RETURNING file_public_id`;
        if (gone?.file_public_id) removeFile(gone.file_public_id);
      }
      forget("ebooks:shelf");
      res.json({ success: true, archived: !!used });
    }),
  );

  // A test download for the admin, so delivery can be checked before anything is sold
  app.post(
    "/api/internal/ebooks/:id/admin-link",
    adminGuard,
    route("admin link", async (req, res) => {
      if (!secret())
        return bad(res, "Set EBOOK_LINK_SECRET on the server first.", 503);
      if (!UUID.test(req.params.id)) return bad(res, "Unknown e-book.");
      res.json({
        success: true,
        path: `/api/mobile/ebooks/file/${makeToken({ a: 1, e: req.params.id })}`,
      });
    }),
  );

  app.get(
    "/api/internal/ebook-orders",
    adminGuard,
    route("admin sales", async (req, res) => {
      const status = ["paid", "refund_due"].includes(String(req.query.status))
        ? String(req.query.status)
        : "all";
      const rows =
        await sql`SELECT o.*, u.email AS user_email, u.full_name AS user_name
      FROM ebook_orders o LEFT JOIN public.ecodata_users u ON u.clerk_user_id = o.clerk_user_id
      WHERE o.status <> 'pending_payment' AND (${status} = 'all' OR o.status = ${status})
      ORDER BY o.created_at DESC LIMIT 200`;
      res.json({ success: true, sales: rows.map(toSale) });
    }),
  );

  // ---- affiliate offers ----
  app.get(
    "/api/internal/affiliates",
    adminGuard,
    route("admin affiliates", async (req, res) => {
      const rows =
        await sql`SELECT * FROM affiliate_links ORDER BY active DESC, featured DESC, sort ASC, created_at DESC LIMIT 200`;
      res.json({ success: true, affiliates: rows.map(toAdminAffiliate) });
    }),
  );

  app.post(
    "/api/internal/affiliates",
    adminGuard,
    route("admin affiliate create", async (req, res) => {
      const { error, value: v } = cleanAffiliate(req.body);
      if (error) return bad(res, error);
      const [row] =
        await sql`INSERT INTO affiliate_links (title, merchant, summary, price_text, category, cover_url, url, featured, active)
      VALUES (${v.title}, ${v.merchant}, ${v.summary}, ${v.priceText}, ${v.category}, ${v.cover}, ${v.url}, ${v.featured}, ${v.active}) RETURNING *`;
      forget("ebooks:shelf");
      res.json({ success: true, affiliate: toAdminAffiliate(row) });
    }),
  );

  app.put(
    "/api/internal/affiliates/:id",
    adminGuard,
    route("admin affiliate update", async (req, res) => {
      if (!UUID.test(req.params.id)) return bad(res, "Unknown offer.");
      const { error, value: v } = cleanAffiliate(req.body);
      if (error) return bad(res, error);
      const [row] =
        await sql`UPDATE affiliate_links SET title = ${v.title}, merchant = ${v.merchant}, summary = ${v.summary}, price_text = ${v.priceText},
      category = ${v.category}, cover_url = ${v.cover}, url = ${v.url}, featured = ${v.featured}, active = ${v.active}, updated_at = NOW()
      WHERE id = ${req.params.id}::uuid RETURNING *`;
      if (!row) return bad(res, "Offer not found.", 404);
      forget("ebooks:shelf");
      res.json({ success: true, affiliate: toAdminAffiliate(row) });
    }),
  );

  app.delete(
    "/api/internal/affiliates/:id",
    adminGuard,
    route("admin affiliate delete", async (req, res) => {
      if (!UUID.test(req.params.id)) return bad(res, "Unknown offer.");
      await sql`DELETE FROM affiliate_links WHERE id = ${req.params.id}::uuid`;
      forget("ebooks:shelf");
      res.json({ success: true });
    }),
  );

  // ---- people who want to sell ----
  app.get(
    "/api/internal/ebook-sellers",
    adminGuard,
    route("admin sellers", async (req, res) => {
      const status = SELLER_STATUSES.includes(String(req.query.status))
        ? String(req.query.status)
        : "all";
      const rows =
        await sql`SELECT r.*, u.email AS user_email FROM ebook_seller_requests r
      LEFT JOIN public.ecodata_users u ON u.clerk_user_id = r.clerk_user_id
      WHERE (${status} = 'all' OR r.status = ${status}) ORDER BY r.created_at DESC LIMIT 200`;
      res.json({ success: true, requests: rows.map(toSeller) });
    }),
  );

  app.put(
    "/api/internal/ebook-sellers/:id",
    adminGuard,
    route("admin seller update", async (req, res) => {
      if (!UUID.test(req.params.id)) return bad(res, "Unknown request.");
      const status = String(req.body?.status || "");
      if (!SELLER_STATUSES.includes(status)) return bad(res, "Unknown status.");
      const note =
        req.body?.adminNote === undefined
          ? null
          : text(req.body.adminNote, 500);
      const [row] =
        await sql`UPDATE ebook_seller_requests SET status = ${status}, admin_note = COALESCE(${note}, admin_note), updated_at = NOW()
                            WHERE id = ${req.params.id}::uuid RETURNING *`;
      if (!row) return bad(res, "Request not found.", 404);
      res.json({ success: true, request: toSeller(row) });
    }),
  );
}
