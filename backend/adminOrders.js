import crypto from "node:crypto";
import { clerkClient, getAuth } from "@clerk/express";
import sql from "./db.js";

const STATUSES = ["processing", "delivered", "failed", "review", "refunded"];
const DELIVERIES = ["normal", "express", "verified"];
const NETWORKS = ["mtn", "telecel", "airteltigo"];
const PHONE = /^0\d{9}$/;
const CLERK_ID = /^user_[A-Za-z0-9]{10,60}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const text = (v, max) =>
  String(v ?? "")
    .trim()
    .slice(0, max);
const bad = (res, message, status = 400) =>
  res.status(status).json({ success: false, message });
const ms = (d) => (d ? new Date(d).getTime() : null);

// Admin only, so the database's own message is shown: it says exactly what went wrong
const route = (label, handler) => async (req, res) => {
  try {
    await handler(req, res);
  } catch (error) {
    console.error(`[admin] ${label} failed:`, error.message);
    if (!res.headersSent)
      res
        .status(500)
        .json({ success: false, message: `${label} failed: ${error.message}` });
  }
};

// Every manual change is written down, with the admin's account id
async function audit(req, action, target, detail = {}) {
  try {
    const { userId } = getAuth(req);
    await sql`INSERT INTO admin_audit (actor, action, target, detail) VALUES (${userId ?? ""}, ${action}, ${target}, ${JSON.stringify(detail)}::jsonb)`;
  } catch (error) {
    console.error("[admin] could not write the audit line:", error.message);
  }
}

const toUser = (r) => ({
  clerkUserId: r.clerk_user_id,
  fullName: r.full_name ?? "",
  email: r.email ?? "",
  phone: r.phone ?? "",
  createdAt: ms(r.created_at),
});

const toRow = (r) => ({
  id: r.id,
  createdAt: ms(r.created_at),
  deliveredAt: ms(r.delivered_at),
  clerkUserId: r.clerk_user_id,
  delivery: r.package,
  network: r.network,
  size: r.size,
  price: Number(r.price),
  phone: r.phone,
  vendor: r.vendor,
  status: r.status,
  providerStatus: r.provider_status,
  kept: !!r.status_manually_overridden,
  source: r.source,
  orderId: r.order_id,
  vendorRef: r.vendor_ref,
  providerRef: r.provider_ref,
  paymentRef: r.payment_ref,
  reference: r.checkout_ref ? `${r.checkout_ref}-${r.line_no}` : "",
  userName: r.full_name ?? "",
  userEmail: r.email ?? "",
});

export function registerAdminOrderRoutes(app, { adminGuard } = {}) {
  if (!adminGuard) return;

  // ===== Customers =====
  app.get(
    "/api/internal/users",
    adminGuard,
    route("Find user", async (req, res) => {
      const q = text(req.query.q, 80);
      if (q.length < 2) return res.json({ success: true, users: [] });
      const like = `%${q.replace(/[\\%_]/g, "\\$&")}%`;
      const rows =
        await sql`SELECT clerk_user_id, full_name, email, phone, created_at FROM public.ecodata_users
      WHERE full_name ILIKE ${like} OR email ILIKE ${like} OR phone ILIKE ${like} OR clerk_user_id ILIKE ${like}
      ORDER BY created_at DESC LIMIT 20`;
      res.json({ success: true, users: rows.map(toUser) });
    }),
  );

  // For an account whose row never reached the database: made from the Clerk user id alone
  app.post(
    "/api/internal/users",
    adminGuard,
    route("Create user", async (req, res) => {
      const id = text(req.body?.clerkUserId, 80);
      if (!CLERK_ID.test(id))
        return bad(
          res,
          "That does not look like a Clerk user id. It starts with user_.",
        );

      const [existing] =
        await sql`SELECT clerk_user_id, full_name, email, phone, created_at FROM public.ecodata_users WHERE clerk_user_id = ${id} LIMIT 1`;
      if (existing)
        return res.json({
          success: true,
          created: false,
          user: toUser(existing),
          message: "This account is already in the database.",
        });

      let full = text(req.body?.fullName, 120);
      let email = text(req.body?.email, 160);
      const phone = text(req.body?.phone, 10);
      if (phone && !PHONE.test(phone))
        return bad(
          res,
          "The phone number must have 10 digits and start with 0.",
        );

      // Ask Clerk for the details, so nothing has to be typed
      let first = "";
      let last = "";
      try {
        const u = await clerkClient.users.getUser(id);
        first = u.firstName ?? "";
        last = u.lastName ?? "";
        const primary =
          u.emailAddresses?.find((e) => e.id === u.primaryEmailAddressId) ??
          u.emailAddresses?.[0];
        email = primary?.emailAddress ?? email;
        full = [first, last].filter(Boolean).join(" ") || full;
      } catch (error) {
        if (error?.status === 404)
          return bad(
            res,
            "Clerk has no user with that id. Check it in the Clerk dashboard.",
            404,
          );
        console.warn(
          "[admin] Clerk could not be asked, using the typed details:",
          error.message,
        );
      }
      if (!full) full = email ? email.split("@")[0] : "EcoData customer";
      if (!first) {
        const parts = full.split(/\s+/);
        first = parts[0];
        last = parts.slice(1).join(" ");
      }

      const [row] = await sql`
      INSERT INTO public.ecodata_users (clerk_user_id, first_name, last_name, full_name, email, phone)
      SELECT ${id}, ${first}, ${last}, ${full}, ${email || null}, ${phone || null}
      WHERE NOT EXISTS (SELECT 1 FROM public.ecodata_users WHERE clerk_user_id = ${id})
      RETURNING clerk_user_id, full_name, email, phone, created_at`;
      if (!row)
        return res.json({
          success: true,
          created: false,
          message: "This account was just added by something else.",
        });

      await audit(req, "user.create", id, { full, email });
      res.json({ success: true, created: true, user: toUser(row) });
    }),
  );

  // ===== Orders =====
  app.get(
    "/api/internal/orders",
    adminGuard,
    route("Find orders", async (req, res) => {
      const q = text(req.query.q, 80);
      const status = [...STATUSES].includes(String(req.query.status))
        ? String(req.query.status)
        : "all";
      const like = `%${q.replace(/[\\%_]/g, "\\$&")}%`;
      const rows = await sql`
      SELECT o.*, u.full_name, u.email
      FROM orders o LEFT JOIN public.ecodata_users u ON u.clerk_user_id = o.clerk_user_id
      WHERE (${status} = 'all' OR o.status = ${status})
        AND (${q} = '' OR o.phone ILIKE ${like} OR o.order_id ILIKE ${like} OR o.vendor_ref ILIKE ${like} OR o.provider_ref ILIKE ${like}
             OR o.payment_ref ILIKE ${like} OR o.checkout_ref ILIKE ${like} OR o.clerk_user_id ILIKE ${like}
             OR u.email ILIKE ${like} OR u.full_name ILIKE ${like})
      ORDER BY o.created_at DESC LIMIT 50`;
      res.json({ success: true, orders: rows.map(toRow) });
    }),
  );

  // Creates an order record for a customer. It charges nothing and does not contact the vendor.
  app.post(
    "/api/internal/orders",
    adminGuard,
    route("Create order", async (req, res) => {
      const b = req.body ?? {};
      const userId = text(b.clerkUserId, 80);
      const delivery = text(b.delivery, 20).toLowerCase();
      const network = text(b.network, 20).toLowerCase();
      const size = text(b.size, 12).toUpperCase().replace(/\s+/g, "");
      const phone = text(b.phone, 10);
      const price = Number(b.price);
      const status = text(b.status, 20).toLowerCase();
      const vendorRef = text(b.vendorRef, 80) || null;
      const paymentRef = text(b.paymentRef, 80) || null;
      const keep = b.keepStatus === true;

      if (!CLERK_ID.test(userId)) return bad(res, "Choose the customer first.");
      if (!DELIVERIES.includes(delivery))
        return bad(res, "Choose Normal, Express or Verified.");
      if (!NETWORKS.includes(network)) return bad(res, "Choose the network.");
      if (!/^\d+(\.\d+)?GB$/.test(size))
        return bad(res, "Write the size like 5GB.");
      if (!PHONE.test(phone))
        return bad(
          res,
          "The recipient number must have 10 digits and start with 0.",
        );
      if (!Number.isFinite(price) || price <= 0 || price > 100000)
        return bad(res, "Enter the price in GHS.");
      if (!STATUSES.includes(status)) return bad(res, "Choose a status.");

      // When the order really happened, so it lands in the right month for rankings and history
      let placedAt = null;
      if (b.placedAt) {
        const t = new Date(b.placedAt);
        if (
          Number.isNaN(t.getTime()) ||
          t.getTime() > Date.now() + 60_000 ||
          Date.now() - t.getTime() > 90 * 86_400_000
        ) {
          return bad(
            res,
            "The order time must be in the past, within the last 90 days.",
          );
        }
        placedAt = t.toISOString();
      }

      const [user] =
        await sql`SELECT clerk_user_id FROM public.ecodata_users WHERE clerk_user_id = ${userId} LIMIT 1`;
      if (!user)
        return bad(
          res,
          "This account is not in the database yet. Add it first in the Add user tab.",
          404,
        );

      const [dup] =
        await sql`SELECT checkout_ref FROM orders WHERE clerk_user_id = ${userId} AND phone = ${phone} AND size = ${size} AND package = ${delivery}
                            AND source = 'admin' AND created_at > NOW() - INTERVAL '10 minutes' LIMIT 1`;
      if (dup)
        return bad(
          res,
          `An identical order was created in the last 10 minutes (${dup.checkout_ref}). Look for it in Find orders.`,
          409,
        );

      const checkoutRef = `ADM${Date.now().toString(36).toUpperCase()}${crypto.randomBytes(2).toString("hex").toUpperCase()}`;
      const vendor = delivery === "normal" ? "datamart" : "swiftdata"; // the same rule as the rest of the site

      const [row] = await sql`
      INSERT INTO orders (checkout_ref, line_no, clerk_user_id, package, network, size, price, phone, vendor, vendor_ref, payment_ref,
                          status, provider_status, status_manually_overridden, source, created_at, updated_at, delivered_at)
      VALUES (${checkoutRef}, 1, ${userId}, ${delivery}, ${network}, ${size}, ${price}, ${phone}, ${vendor}, ${vendorRef}, ${paymentRef},
              ${status}, 'admin', ${keep}, 'admin', COALESCE(${placedAt}::timestamptz, NOW()), NOW(),
              CASE WHEN ${status} = 'delivered' THEN COALESCE(${placedAt}::timestamptz, NOW()) ELSE NULL END)
      RETURNING *`;

      await audit(req, "order.create", `${checkoutRef}-1`, {
        userId,
        delivery,
        network,
        size,
        phone,
        price,
        status,
        vendorRef,
        paymentRef,
      });
      res.json({ success: true, order: toRow(row) });
    }),
  );

  // Sets an order's status by hand
  app.put(
    "/api/internal/orders/:id/status",
    adminGuard,
    route("Change status", async (req, res) => {
      if (!UUID.test(req.params.id)) return bad(res, "Unknown order.");
      const status = text(req.body?.status, 20).toLowerCase();
      if (!STATUSES.includes(status)) return bad(res, "Choose a status.");
      const keep = req.body?.keepStatus === true;

      const [old] =
        await sql`SELECT status, checkout_ref, line_no FROM orders WHERE id = ${req.params.id}::uuid LIMIT 1`;
      if (!old) return bad(res, "Order not found.", 404);

      const [row] = await sql`
      UPDATE orders SET status = ${status}, status_manually_overridden = ${keep},
        delivered_at = CASE WHEN ${status} = 'delivered' THEN COALESCE(delivered_at, NOW()) ELSE NULL END,
        synced_at = CASE WHEN ${status} = 'processing' THEN NULL ELSE synced_at END,
        updated_at = NOW()
      WHERE id = ${req.params.id}::uuid
      RETURNING id, status, status_manually_overridden, delivered_at`;

      await audit(req, "order.status", `${old.checkout_ref}-${old.line_no}`, {
        from: old.status,
        to: status,
        keep,
      });
      res.json({
        success: true,
        order: {
          id: row.id,
          status: row.status,
          kept: !!row.status_manually_overridden,
          deliveredAt: ms(row.delivered_at),
        },
      });
    }),
  );
}
