import crypto from "node:crypto";
import { getAuth } from "@clerk/express";
import { v2 as cloudinary } from "cloudinary";
import multer from "multer";
import sql from "./db.js";
import { forget, memo } from "./memo.js";
import { verifyWithPaystack } from "./paystackVerify.js";

const FEE_RATE = 0.0195; // the same payment fee as bundles, products and e-books
const MAX_QTY = 10; // tickets in one purchase
const DEFAULT_AD_FEE = Number(process.env.ANNOUNCEMENT_FEE_GHS) || 0; // suggested when you approve an announcement
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PHONE = /^0\d{9}$/;
const ALPHA = "ABCDEFGHJKMNPQRSTUVWXYZ23456789"; // no 0, O, 1, I or L: they get mixed up when read aloud

const round2 = (n) => Math.round(n * 100) / 100;
const text = (v, max) =>
  String(v ?? "")
    .trim()
    .slice(0, max);
const ms = (d) => (d ? new Date(d).getTime() : null);
const bad = (res, message, status = 400, extra = {}) =>
  res.status(status).json({ success: false, message, ...extra });
const iso = (v) => {
  if (!v) return null;
  const t = new Date(v);
  return Number.isNaN(t.getTime()) ? null : t.toISOString();
};
const slugify = (s) =>
  String(s)
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^\w\s-]/g, "")
    .trim()
    .replace(/[\s_-]+/g, "-")
    .slice(0, 50);
const makeRef = (prefix) =>
  `${prefix}${Date.now().toString(36).toUpperCase()}${crypto.randomBytes(3).toString("hex").toUpperCase()}`;
const group4 = () =>
  Array.from(crypto.randomBytes(4), (b) => ALPHA[b % ALPHA.length]).join("");
const ticketCode = () => `${group4()}-${group4()}`;
// The website uses this same expression, so both sides agree to the pesewa
const totalFor = (subtotal) =>
  Math.round(round2(subtotal) * (1 + FEE_RATE) * 100) / 100;

const route = (label, handler) => async (req, res) => {
  try {
    await handler(req, res);
  } catch (error) {
    console.error(`[events] ${label} failed:`, error.message);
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

function cleanLink(raw) {
  const v = text(raw, 300);
  if (!v) return { value: "" };
  try {
    if (new URL(v).protocol === "https:") return { value: v };
  } catch {}
  return { error: "The link must start with https://" };
}

// ---- banner uploads: signed-in people only, pictures only, a few an hour ----
const bannerUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024, files: 1 },
  fileFilter: (req, f, cb) =>
    cb(null, /^image\/(jpeg|png|webp)$/.test(f.mimetype)),
});
const recentUploads = new Map();
const uploadAllowed = (userId) => {
  const now = Date.now();
  const list = (recentUploads.get(userId) ?? []).filter(
    (t) => now - t < 3_600_000,
  );
  if (list.length >= 10) return false;
  list.push(now);
  recentUploads.set(userId, list);
  return true;
};
const sendBanner = (buffer) =>
  new Promise((resolve, reject) =>
    cloudinary.uploader
      .upload_stream(
        {
          folder: "ecodata/event-banners",
          resource_type: "image",
          transformation: [
            { width: 1600, height: 900, crop: "limit" },
            { quality: "auto", fetch_format: "auto" },
          ],
        },
        (e, r) => (e ? reject(e) : resolve(r)),
      )
      .end(buffer),
  );

// ---- checking a submission ----
function cleanEvent(b = {}) {
  const kind = b.kind === "ticket" || b.kind === "announcement" ? b.kind : "";
  const v = {
    kind,
    title: text(b.title, 120),
    summary: text(b.summary, 200),
    description: text(b.description, 4000),
    hostName: text(b.hostName, 80),
    hostPhone: text(b.hostPhone, 10),
    hostEmail: text(b.hostEmail, 120),
    category: text(b.category, 40),
    venue: text(b.venue, 120),
    region: text(b.region, 40),
    city: text(b.city, 60),
    address: text(b.address, 200),
    banner: text(b.banner, 400),
    publicContact: b.publicContact === true,
    startsAt: iso(b.startsAt),
    endsAt: iso(b.endsAt),
    price: b.price === "" || b.price == null ? null : Number(b.price),
    capacity:
      b.capacity === "" || b.capacity == null ? null : Number(b.capacity),
  };
  const link = cleanLink(b.link);
  if (link.error) return { error: link.error };
  v.link = link.value;

  if (!kind) return { error: "Choose the type of listing." };
  if (v.title.length < 5)
    return { error: "Give it a title (at least 5 characters)." };
  if (v.description.length < 20)
    return { error: "Describe it (at least 20 characters)." };
  if (v.hostName.length < 2)
    return { error: "Enter the host or business name." };
  if (!PHONE.test(v.hostPhone))
    return { error: "Enter a 10-digit host phone number starting with 0." };
  if (v.hostEmail && !/^\S+@\S+\.\S+$/.test(v.hostEmail))
    return { error: "Enter a valid email, or leave it empty." };
  if (!v.banner.startsWith("https://res.cloudinary.com/"))
    return { error: "Upload a banner picture." };

  const now = Date.now();
  if (kind === "ticket") {
    if (v.venue.length < 2 || v.region.length < 3 || v.city.length < 2)
      return { error: "Add the venue, region and town." };
    const start = v.startsAt ? new Date(v.startsAt).getTime() : 0;
    if (!start || start < now + 3_600_000 || start > now + 2 * 365 * 86_400_000)
      return { error: "Choose a start time at least an hour from now." };
    if (v.endsAt && new Date(v.endsAt).getTime() <= start)
      return { error: "The end must come after the start." };
    if (!Number.isFinite(v.price) || v.price <= 0 || v.price > 100000)
      return { error: "Enter the ticket price in GHS." };
    if (
      v.capacity !== null &&
      (!Number.isInteger(v.capacity) || v.capacity < 1 || v.capacity > 100000)
    )
      return { error: "Capacity must be a whole number, or empty." };
    v.price = round2(v.price);
  } else {
    const end = v.endsAt ? new Date(v.endsAt).getTime() : 0;
    if (!end || end <= now || end > now + 180 * 86_400_000)
      return {
        error: "Choose how long it should show, within the next 180 days.",
      };
    v.price = null;
    v.capacity = null;
  }
  return { value: v };
}

// ---- shapes sent to the website ----
const toEvent = (r, full = false) => ({
  id: r.id,
  slug: r.slug,
  kind: r.kind,
  title: r.title,
  summary: r.summary,
  host: r.host_name,
  category: r.category,
  venue: r.venue,
  region: r.region,
  city: r.city,
  address: r.address,
  startsAt: ms(r.starts_at),
  endsAt: ms(r.ends_at),
  price: r.price == null ? null : Number(r.price),
  capacity: r.capacity,
  left: r.capacity == null ? null : Math.max(r.capacity - (r.sold ?? 0), 0),
  banner: r.banner_url,
  link: r.link,
  contact: r.public_contact
    ? { phone: r.host_phone, email: r.host_email }
    : null,
  ...(full ? { description: r.description } : {}),
});

const toMine = (r) => ({
  id: r.id,
  slug: r.slug,
  kind: r.kind,
  title: r.title,
  banner: r.banner_url,
  status: r.status,
  adminNote: r.admin_note,
  startsAt: ms(r.starts_at),
  endsAt: ms(r.ends_at),
  price: r.price == null ? null : Number(r.price),
  sold: r.sold ?? 0,
  fee: r.fee == null ? null : Number(r.fee),
  payAmount: r.fee > 0 ? totalFor(Number(r.fee)) : 0,
  feePaid: !!r.fee_paid_at,
});

const toAdminEvent = (r) => ({
  ...toEvent(r, true),
  status: r.status,
  hostPhone: r.host_phone,
  hostEmail: r.host_email,
  publicContact: r.public_contact,
  fee: r.fee == null ? null : Number(r.fee),
  feePaid: !!r.fee_paid_at,
  adminNote: r.admin_note,
  sold: r.sold ?? 0,
  hostSentAt: ms(r.host_sent_at),
  ownerName: r.owner_name ?? "",
  ownerEmail: r.owner_email ?? "",
  createdAt: ms(r.created_at),
});

// ---- tickets and payments ----
async function ensureTickets(order) {
  const [have] =
    await sql`SELECT COUNT(*)::int AS n FROM event_tickets WHERE order_id = ${order.id}::uuid`;
  const missing = order.qty - have.n;
  if (missing <= 0) return;
  for (let attempt = 0; attempt < 3; attempt++) {
    const codes = Array.from({ length: missing }, ticketCode);
    try {
      await sql`INSERT INTO event_tickets (order_id, event_id, code, holder_name)
                SELECT ${order.id}::uuid, ${order.event_id}::uuid, c, ${order.buyer_name} FROM unnest(${codes}::text[]) AS c`;
      return;
    } catch (error) {
      if (error.code !== "23505" || attempt === 2) throw error; // a code clash is very rare: try new codes
    }
  }
}

// Turns a verified payment into tickets. Safe to call twice: only one call can win.
async function settleTicket(order) {
  const v = await verifyWithPaystack(order.reference);
  if (!v.ok) return "unknown";
  if (!v.paid) return "unpaid";

  if (
    v.pesewas !== Math.round(Number(order.amount) * 100) ||
    (v.currency && v.currency !== "GHS")
  ) {
    await sql`UPDATE event_orders SET status = 'refund_due', paid_at = NOW(), updated_at = NOW(),
              admin_note = ${`Paid ${v.pesewas / 100} ${v.currency || ""}, expected ${order.amount}`}
              WHERE id = ${order.id}::uuid AND status = 'pending_payment'`;
    return "refund_due";
  }

  const [won] =
    await sql`UPDATE event_orders SET status = 'paid', paid_at = NOW(), updated_at = NOW()
                          WHERE id = ${order.id}::uuid AND status = 'pending_payment' RETURNING id`;
  if (!won) {
    await ensureTickets(order);
    return "paid";
  }

  // The seats: count the paid orders up to and including this one
  const [e] =
    await sql`SELECT capacity FROM events WHERE id = ${order.event_id}::uuid`;
  if (e?.capacity != null) {
    const [c] =
      await sql`SELECT COALESCE(SUM(o.qty), 0)::int AS n FROM event_orders o
      WHERE o.event_id = ${order.event_id}::uuid AND o.status = 'paid'
        AND (o.paid_at, o.id) <= (SELECT paid_at, id FROM event_orders WHERE id = ${order.id}::uuid)`;
    if (c.n > e.capacity) {
      await sql`UPDATE event_orders SET status = 'refund_due', admin_note = 'Paid, but the event sold out', updated_at = NOW() WHERE id = ${order.id}::uuid`;
      forget("events:live");
      return "refund_due";
    }
  }
  await ensureTickets(order);
  forget("events:live");
  return "paid";
}

// The host's listing fee for an announcement
async function settleFee(fee) {
  const v = await verifyWithPaystack(fee.reference);
  if (!v.ok) return "unknown";
  if (!v.paid) return "unpaid";

  if (
    v.pesewas !== Math.round(Number(fee.amount) * 100) ||
    (v.currency && v.currency !== "GHS")
  ) {
    await sql`UPDATE event_fees SET status = 'refund_due', paid_at = NOW() WHERE id = ${fee.id}::uuid AND status = 'pending_payment'`;
    return "refund_due";
  }
  const [won] =
    await sql`UPDATE event_fees SET status = 'paid', paid_at = NOW() WHERE id = ${fee.id}::uuid AND status = 'pending_payment' RETURNING id`;
  if (!won) return "paid";

  const [live] =
    await sql`UPDATE events SET status = 'live', fee_paid_at = NOW(), updated_at = NOW()
                           WHERE id = ${fee.event_id}::uuid AND status = 'awaiting_payment' RETURNING id`;
  if (!live) {
    await sql`UPDATE event_fees SET status = 'refund_due' WHERE id = ${fee.id}::uuid`; // the listing was removed in the meantime
    return "refund_due";
  }
  forget("events:live");
  return "paid";
}

const lastCheckout = new Map();

export function registerEventRoutes(app, { adminGuard } = {}) {
  // ===== Public: everyone sees the live listings, read at most once a minute =====
  const liveList = () =>
    memo(
      "events:live",
      60_000,
      () => sql`
      SELECT e.*, COALESCE((SELECT SUM(o.qty) FROM event_orders o WHERE o.event_id = e.id AND o.status = 'paid'), 0)::int AS sold
      FROM events e
      WHERE e.status = 'live' AND COALESCE(e.ends_at, e.starts_at + INTERVAL '6 hours') > NOW()
      ORDER BY COALESCE(e.starts_at, e.created_at) ASC LIMIT 200`,
    );

  app.get(
    "/api/mobile/events",
    route("list", async (req, res) => {
      const rows = await liveList();
      res.set("Cache-Control", "public, max-age=60");
      res.json({ success: true, events: rows.map((r) => toEvent(r)) });
    }),
  );

  app.get(
    "/api/mobile/events/:slug",
    route("detail", async (req, res) => {
      const row = (await liveList()).find(
        (r) => r.slug === text(req.params.slug, 120),
      );
      if (!row) return bad(res, "This event is not available.", 404);
      res.set("Cache-Control", "public, max-age=60");
      res.json({ success: true, event: toEvent(row, true) });
    }),
  );

  // ===== Hosts and advertisers =====
  app.post(
    "/api/mobile/events/banner",
    (req, res, next) =>
      bannerUpload.single("banner")(req, res, (err) =>
        err
          ? bad(
              res,
              err.code === "LIMIT_FILE_SIZE"
                ? "The picture must be 5 MB or smaller."
                : "Could not read the picture.",
            )
          : next(),
      ),
    route("banner", async (req, res) => {
      const userId = signedIn(req, res);
      if (!userId) return;
      if (!req.file) return bad(res, "Choose a JPG, PNG or WebP picture.");
      if (!uploadAllowed(userId))
        return bad(res, "Too many uploads. Please try again in an hour.", 429);
      if (!cloudinary.config().cloud_name)
        return bad(res, "Cloudinary is not set up on the server.", 500);
      res.json({
        success: true,
        url: (await sendBanner(req.file.buffer)).secure_url,
      });
    }),
  );

  app.post(
    "/api/mobile/events",
    route("submit", async (req, res) => {
      const userId = signedIn(req, res);
      if (!userId) return;
      const { error, value: v } = cleanEvent(req.body);
      if (error) return bad(res, error);

      const [today] =
        await sql`SELECT COUNT(*)::int AS n FROM events WHERE owner_id = ${userId} AND created_at > NOW() - INTERVAL '24 hours'`;
      if (today.n >= 5)
        return bad(
          res,
          "You have sent several listings today. We will review them first.",
          429,
        );

      const slug = `${slugify(v.title) || "event"}-${crypto.randomBytes(2).toString("hex")}`;
      const [row] = await sql`
      INSERT INTO events (slug, kind, owner_id, title, summary, description, host_name, host_phone, host_email, category, venue, region, city, address,
                          link, banner_url, public_contact, starts_at, ends_at, price, capacity)
      VALUES (${slug}, ${v.kind}, ${userId}, ${v.title}, ${v.summary}, ${v.description}, ${v.hostName}, ${v.hostPhone}, ${v.hostEmail}, ${v.category},
              ${v.venue}, ${v.region}, ${v.city}, ${v.address}, ${v.link}, ${v.banner}, ${v.publicContact}, ${v.startsAt}, ${v.endsAt}, ${v.price}, ${v.capacity})
      RETURNING id, slug`;
      res.json({ success: true, id: row.id, slug: row.slug });
    }),
  );

  app.get(
    "/api/mobile/my-events",
    route("mine", async (req, res) => {
      const userId = signedIn(req, res);
      if (!userId) return;
      const rows = await sql`
      SELECT e.*, COALESCE((SELECT SUM(o.qty) FROM event_orders o WHERE o.event_id = e.id AND o.status = 'paid'), 0)::int AS sold
      FROM events e WHERE e.owner_id = ${userId} ORDER BY e.created_at DESC LIMIT 100`;
      res.json({ success: true, events: rows.map(toMine) });
    }),
  );

  // The host pays the listing fee the admin set when approving an announcement
  app.post(
    "/api/mobile/events/:id/fee-checkout",
    route("fee checkout", async (req, res) => {
      const userId = signedIn(req, res);
      if (!userId) return;
      if (!UUID.test(req.params.id)) return bad(res, "Unknown listing.");
      const [e] =
        await sql`SELECT id, fee FROM events WHERE id = ${req.params.id}::uuid AND owner_id = ${userId} AND status = 'awaiting_payment' AND fee > 0 LIMIT 1`;
      if (!e) return bad(res, "There is no fee to pay for this listing.", 404);

      const amount = totalFor(Number(e.fee));
      const reference = makeRef("EAD");
      await sql`INSERT INTO event_fees (reference, event_id, clerk_user_id, amount) VALUES (${reference}, ${e.id}::uuid, ${userId}, ${amount})`;
      res.json({ success: true, reference, amount });
    }),
  );

  // ===== Ticket buyers =====
  app.post(
    "/api/mobile/events/:id/checkout",
    route("ticket checkout", async (req, res) => {
      const userId = signedIn(req, res);
      if (!userId) return;
      if (Date.now() - (lastCheckout.get(userId) ?? 0) < 2000)
        return bad(res, "Please wait a moment and try again.", 429);
      lastCheckout.set(userId, Date.now());

      if (!UUID.test(req.params.id)) return bad(res, "Unknown event.");
      const qty = Number(req.body?.qty);
      if (!Number.isInteger(qty) || qty < 1 || qty > MAX_QTY)
        return bad(res, `Choose 1 to ${MAX_QTY} tickets.`);

      const [e] =
        await sql`SELECT * FROM events WHERE id = ${req.params.id}::uuid AND status = 'live' AND kind = 'ticket' AND starts_at > NOW() LIMIT 1`;
      if (!e) return bad(res, "Tickets for this event are not on sale.", 404);

      // The buyer's details come from their account
      const [u] =
        await sql`SELECT full_name, email, phone FROM public.ecodata_users WHERE clerk_user_id = ${userId} LIMIT 1`;
      if (!u)
        return bad(
          res,
          "Your account is still being set up. Please try again in a moment.",
          409,
        );
      const phone = PHONE.test(u.phone ?? "")
        ? u.phone
        : text(req.body?.phone, 10);
      if (!PHONE.test(phone))
        return bad(
          res,
          "Add your phone number, so the host can reach you.",
          400,
          { code: "PHONE_REQUIRED" },
        );

      if (e.capacity !== null) {
        const [c] =
          await sql`SELECT COALESCE(SUM(qty), 0)::int AS n FROM event_orders WHERE event_id = ${e.id}::uuid
                            AND (status = 'paid' OR (status = 'pending_payment' AND created_at > NOW() - INTERVAL '30 minutes'))`;
        const left = Math.max(e.capacity - c.n, 0);
        if (left < qty)
          return bad(
            res,
            left > 0
              ? `Only ${left} ticket${left === 1 ? "" : "s"} left.`
              : "This event is sold out.",
            409,
          );
      }

      const [open] =
        await sql`SELECT COUNT(*)::int AS n FROM event_orders WHERE clerk_user_id = ${userId} AND status = 'pending_payment' AND created_at > NOW() - INTERVAL '1 hour'`;
      if (open.n >= 10)
        return bad(
          res,
          "You have too many unpaid orders. Please try again later.",
          429,
        );

      const subtotal = round2(Number(e.price) * qty);
      const amount = totalFor(subtotal);
      const reference = makeRef("ETK");
      await sql`INSERT INTO event_orders (reference, event_id, clerk_user_id, buyer_name, buyer_email, buyer_phone, qty, unit_price, subtotal, amount)
              VALUES (${reference}, ${e.id}::uuid, ${userId}, ${u.full_name || "EcoData customer"}, ${u.email ?? ""}, ${phone}, ${qty}, ${Number(e.price)}, ${subtotal}, ${amount})`;
      res.json({ success: true, reference, amount, subtotal });
    }),
  );

  // After Paystack: a ticket payment or a listing fee, told apart by the reference
  app.post(
    "/api/mobile/events/confirm",
    route("confirm", async (req, res) => {
      const userId = signedIn(req, res);
      if (!userId) return;
      const reference = text(req.body?.reference, 60);
      const waiting = {
        success: false,
        status: "pending",
        message: "We have not received the payment yet.",
      };

      const [order] =
        await sql`SELECT * FROM event_orders WHERE reference = ${reference} AND clerk_user_id = ${userId} LIMIT 1`;
      if (order) {
        let status = order.status;
        if (status === "pending_payment") {
          const s = await settleTicket(order);
          if (s === "unpaid" || s === "unknown") return res.json(waiting);
          status = s;
        } else if (status === "paid") {
          await ensureTickets(order);
        }
        return res.json({
          success: true,
          kind: "ticket",
          status,
          eventId: order.event_id,
        });
      }

      const [fee] =
        await sql`SELECT * FROM event_fees WHERE reference = ${reference} AND clerk_user_id = ${userId} LIMIT 1`;
      if (fee) {
        let status = fee.status;
        if (status === "pending_payment") {
          const s = await settleFee(fee);
          if (s === "unpaid" || s === "unknown") return res.json(waiting);
          status = s;
        }
        return res.json({
          success: true,
          kind: "fee",
          status,
          eventId: fee.event_id,
        });
      }
      bad(res, "Payment not found.", 404);
    }),
  );

  // Finishes payments that were made but never confirmed
  app.post(
    "/api/mobile/events/reconcile",
    route("reconcile", async (req, res) => {
      const userId = signedIn(req, res);
      if (!userId) return;
      const orders =
        await sql`SELECT * FROM event_orders WHERE clerk_user_id = ${userId} AND status = 'pending_payment' AND created_at > NOW() - INTERVAL '48 hours' ORDER BY created_at DESC LIMIT 5`;
      const fees =
        await sql`SELECT * FROM event_fees WHERE clerk_user_id = ${userId} AND status = 'pending_payment' AND created_at > NOW() - INTERVAL '48 hours' ORDER BY created_at DESC LIMIT 5`;
      let settled = 0;
      for (const o of orders)
        if ((await settleTicket(o)) !== "unpaid") settled++;
      for (const f of fees) if ((await settleFee(f)) !== "unpaid") settled++;
      res.json({ success: true, settled });
    }),
  );

  app.get(
    "/api/mobile/my-tickets",
    route("my tickets", async (req, res) => {
      const userId = signedIn(req, res);
      if (!userId) return;
      const rows = await sql`
      SELECT o.id, o.qty, o.amount, o.paid_at, e.slug, e.title, e.banner_url, e.starts_at, e.venue, e.city,
             COALESCE((SELECT array_agg(t.code ORDER BY t.code) FROM event_tickets t WHERE t.order_id = o.id), '{}') AS codes
      FROM event_orders o JOIN events e ON e.id = o.event_id
      WHERE o.clerk_user_id = ${userId} AND o.status = 'paid' ORDER BY e.starts_at DESC LIMIT 100`;
      res.json({
        success: true,
        tickets: rows.map((r) => ({
          orderId: r.id,
          slug: r.slug,
          title: r.title,
          banner: r.banner_url,
          startsAt: ms(r.starts_at),
          venue: r.venue,
          city: r.city,
          qty: r.qty,
          amount: Number(r.amount),
          paidAt: ms(r.paid_at),
          codes: r.codes ?? [],
        })),
      });
    }),
  );

  // ===== Admin only (ADMIN_EMAILS). The website hides these screens, and the server refuses everyone else too. =====
  if (!adminGuard) return;

  app.get(
    "/api/internal/events",
    adminGuard,
    route("admin list", async (req, res) => {
      const status = STATUS_LIST.includes(String(req.query.status))
        ? String(req.query.status)
        : "all";
      const rows = await sql`
      SELECT e.*, u.full_name AS owner_name, u.email AS owner_email,
             COALESCE((SELECT SUM(o.qty) FROM event_orders o WHERE o.event_id = e.id AND o.status = 'paid'), 0)::int AS sold
      FROM events e LEFT JOIN public.ecodata_users u ON u.clerk_user_id = e.owner_id
      WHERE (${status} = 'all' OR e.status = ${status}) ORDER BY e.created_at DESC LIMIT 100`;
      res.json({
        success: true,
        events: rows.map(toAdminEvent),
        defaultFee: DEFAULT_AD_FEE,
      });
    }),
  );

  // approve, reject or unpublish
  app.put(
    "/api/internal/events/:id/review",
    adminGuard,
    route("review", async (req, res) => {
      if (!UUID.test(req.params.id)) return bad(res, "Unknown listing.");
      const decision = String(req.body?.decision || "");
      const note = text(req.body?.note, 300);
      const [e] =
        await sql`SELECT * FROM events WHERE id = ${req.params.id}::uuid LIMIT 1`;
      if (!e) return bad(res, "Listing not found.", 404);

      let status;
      let fee = e.fee;
      if (decision === "approve") {
        if (!["pending", "rejected", "cancelled"].includes(e.status))
          return bad(res, "This listing is already approved.");
        if (e.ends_at && new Date(e.ends_at).getTime() <= Date.now())
          return bad(res, "This listing has already ended.");
        if (e.kind === "announcement") {
          const raw =
            req.body?.fee === "" || req.body?.fee == null
              ? DEFAULT_AD_FEE
              : Number(req.body.fee);
          if (!Number.isFinite(raw) || raw < 0 || raw > 100000)
            return bad(res, "Enter the listing fee in GHS (0 for free).");
          fee = round2(raw);
          status = fee > 0 && !e.fee_paid_at ? "awaiting_payment" : "live";
        } else {
          status = "live";
        }
      } else if (decision === "reject") {
        if (note.length < 3)
          return bad(res, "Write a short reason, so the host can fix it.");
        status = "rejected";
      } else if (decision === "unpublish") {
        status = "cancelled";
      } else {
        return bad(res, "Unknown decision.");
      }

      await sql`UPDATE events SET status = ${status}, fee = ${fee}, admin_note = ${note}, updated_at = NOW() WHERE id = ${req.params.id}::uuid`;
      forget("events:live");
      res.json({ success: true, status });
    }),
  );

  // Everyone who paid, for sending back to the host
  app.get(
    "/api/internal/events/:id/attendees",
    adminGuard,
    route("attendees", async (req, res) => {
      if (!UUID.test(req.params.id)) return bad(res, "Unknown listing.");
      const [e] =
        await sql`SELECT * FROM events WHERE id = ${req.params.id}::uuid LIMIT 1`;
      if (!e) return bad(res, "Listing not found.", 404);
      const rows = await sql`
      SELECT o.id, o.reference, o.buyer_name, o.buyer_email, o.buyer_phone, o.qty, o.amount, o.paid_at,
             COALESCE((SELECT array_agg(t.code ORDER BY t.code) FROM event_tickets t WHERE t.order_id = o.id), '{}') AS codes
      FROM event_orders o WHERE o.event_id = ${req.params.id}::uuid AND o.status = 'paid' ORDER BY o.paid_at ASC`;
      const orders = rows.map((r) => ({
        id: r.id,
        reference: r.reference,
        name: r.buyer_name,
        email: r.buyer_email,
        phone: r.buyer_phone,
        qty: r.qty,
        amount: Number(r.amount),
        paidAt: ms(r.paid_at),
        codes: r.codes ?? [],
      }));
      res.json({
        success: true,
        event: {
          id: e.id,
          title: e.title,
          host: e.host_name,
          hostPhone: e.host_phone,
          hostEmail: e.host_email,
          startsAt: ms(e.starts_at),
          hostSentAt: ms(e.host_sent_at),
        },
        orders,
        totals: {
          orders: orders.length,
          tickets: orders.reduce((n, o) => n + o.qty, 0),
          amount: round2(orders.reduce((n, o) => n + o.amount, 0)),
        },
      });
    }),
  );

  app.post(
    "/api/internal/events/:id/sent",
    adminGuard,
    route("sent", async (req, res) => {
      if (!UUID.test(req.params.id)) return bad(res, "Unknown listing.");
      await sql`UPDATE events SET host_sent_at = NOW() WHERE id = ${req.params.id}::uuid`;
      res.json({ success: true });
    }),
  );
}

const STATUS_LIST = [
  "pending",
  "awaiting_payment",
  "live",
  "rejected",
  "cancelled",
];
