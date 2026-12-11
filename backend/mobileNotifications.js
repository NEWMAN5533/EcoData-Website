import { getAuth } from "@clerk/express";
import sql from "./db.js";
import { sendPush } from "./mobilePush.js";

// Automatic notices only start from this moment, so old orders and members do not flood anyone
const AUTO_START = "2026-11-30T00:00:00Z";

// The screens a notification may open
export const ALLOWED_ROUTES = new Set([
  "/",
  "/orders",
  "/buy",
  "/airtime",
  "/afa",
  "/verify",
  "/vouchers",
  "/instant",
  "/profile",
  "/notifications",
  "/manual",
  "/terms",
  "/help",
  "/testimonial",
]);
const TYPES = new Set([
  "order",
  "airtime",
  "afa",
  "verify",
  "voucher",
  "promo",
  "system",
]);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// ---- The automatic messages: edit the words here ----
const NAMES = { mtn: "MTN", telecel: "Telecel", airteltigo: "AirtelTigo" };
const maskPhone = (p) => `${String(p).slice(0, 3)}•••${String(p).slice(-4)}`;

const TEMPLATES = {
  delivered: (o) => ({
    type: "order",
    title: "Order delivered",
    body: `Your ${o.size} ${o.network} bundle was delivered to ${maskPhone(o.phone)}. Thank you for choosing EcoData!`,
    route: "/orders",
  }),
  reward: (o) => ({
    type: "promo",
    title: "Your free data arrived",
    body: `Your free ${o.size} reward was delivered to ${maskPhone(o.phone)}. Enjoy!`,
    route: "/orders",
  }),
  welcome: (u) => ({
    type: "system",
    title: `Welcome to EcoData${u.name ? `, ${u.name}` : ""}!`,
    body: "Your account is ready. Tap the green + to buy data, or open the menu for airtime, AFA, vouchers and more.",
    route: "/buy",
  }),
};

// Saves a batch of notices. A notice whose key already exists is skipped,
// and only the notices that were really created are pushed, so nothing is ever sent twice.
async function insertNotices(rows) {
  if (!rows.length) return;
  const inserted = await sql`
    INSERT INTO notifications (clerk_user_id, type, title, body, route, dedupe_key, created_by, created_at)
    SELECT * FROM unnest(
      ${rows.map((r) => r.userId)}::text[],
      ${rows.map((r) => r.type)}::text[],
      ${rows.map((r) => r.title)}::text[],
      ${rows.map((r) => r.body)}::text[],
      ${rows.map((r) => r.route)}::text[],
      ${rows.map((r) => r.key)}::text[],
      ${rows.map(() => "system")}::text[],
      ${rows.map((r) => r.at)}::timestamptz[]
    )
    ON CONFLICT (dedupe_key) DO NOTHING
    RETURNING id, clerk_user_id, type, title, body, route`;

  sendPush(
    inserted.map((r) => ({
      userId: r.clerk_user_id,
      id: String(r.id),
      type: r.type,
      title: r.title,
      body: r.body,
      route: r.route,
    })),
  ).catch((e) => console.error("[push] send failed:", e.message));
}

let lastRun = 0;
let busy = false;

// Creates the automatic notices that are due. At most once every 15 seconds, unless forced.
export async function runNotifier({ force = false } = {}) {
  if (busy || (!force && Date.now() - lastRun < 15_000)) return;
  busy = true;
  try {
    // 1. Orders that were delivered
    const delivered = await sql`
      SELECT o.id, o.clerk_user_id, o.network, o.size, o.phone, o.source,
             COALESCE(o.delivered_at, o.updated_at, o.created_at) AS delivered_time
      FROM orders o
      WHERE o.status = 'delivered'
        AND COALESCE(o.delivered_at, o.updated_at, o.created_at) >= ${AUTO_START}::timestamptz
        AND NOT EXISTS (SELECT 1 FROM notifications n WHERE n.dedupe_key = 'order-delivered:' || o.id::text)
      ORDER BY delivered_time
      LIMIT 200`;

    await insertNotices(
      delivered.map((o) => {
        const make =
          o.source === "reward" ? TEMPLATES.reward : TEMPLATES.delivered;
        const t = make({
          size: o.size,
          network: NAMES[o.network] ?? o.network,
          phone: o.phone,
        });
        return {
          userId: o.clerk_user_id,
          ...t,
          key: `order-delivered:${o.id}`,
          at: new Date(o.delivered_time).toISOString(),
        };
      }),
    );

    // 2. New members
    const members = await sql`
      SELECT u.clerk_user_id, u.first_name, u.full_name, u.created_at
      FROM public.ecodata_users u
      WHERE u.created_at >= ${AUTO_START}::timestamptz
        AND NOT EXISTS (SELECT 1 FROM notifications n WHERE n.dedupe_key = 'welcome:' || u.clerk_user_id)
      ORDER BY u.created_at
      LIMIT 200`;

    await insertNotices(
      members.map((u) => {
        const name = String(
          u.first_name || String(u.full_name || "").split(" ")[0] || "",
        ).trim();
        const t = TEMPLATES.welcome({ name });
        return {
          userId: u.clerk_user_id,
          ...t,
          key: `welcome:${u.clerk_user_id}`,
          at: new Date(u.created_at).toISOString(),
        };
      }),
    );
  } finally {
    lastRun = Date.now();
    busy = false;
  }
}

// Every 20 seconds: check open orders with the vendors, then create (and push) any notice that is due.
// This is what notices a delivery even when nobody has the app open.
export function startNotifier(syncOrders) {
  const tick = async () => {
    try {
      await syncOrders?.();
      await runNotifier({ force: true });
    } catch (e) {
      console.error("[notifications] run failed:", e.message);
    }
  };
  setTimeout(tick, 20_000);
  setInterval(tick, 20_000);
}

export function registerMobileNotificationRoutes(app, { adminGuard } = {}) {
  // Admin routes only work behind the admin check. If none is given they refuse everybody.
  const admin =
    adminGuard ??
    ((req, res) => {
      console.error(
        "[admin] refused: no adminGuard was given to registerMobileNotificationRoutes",
      );
      return res
        .status(503)
        .json({ success: false, message: "Admin routes are disabled." });
    });

  // The user's notifications: their own, plus announcements made since they joined
  app.get("/api/mobile/notifications", async (req, res) => {
    try {
      const { userId } = getAuth(req);
      if (!userId)
        return res
          .status(401)
          .json({ success: false, message: "Please sign in to continue." });

      // New automatic notices are created first. This never holds the screen up for more than 3 seconds.
      await Promise.race([
        runNotifier().catch((e) =>
          console.error("[notifications] run failed:", e.message),
        ),
        new Promise((r) => setTimeout(r, 3000)),
      ]);

      const rows = await sql`
        SELECT n.id, n.type, n.title, n.body, n.route, n.created_at, (r.notification_id IS NOT NULL) AS read
        FROM notifications n
        JOIN public.ecodata_users me ON me.clerk_user_id = ${userId}
        LEFT JOIN notification_reads r ON r.notification_id = n.id AND r.clerk_user_id = ${userId}
        WHERE n.clerk_user_id = ${userId} OR (n.clerk_user_id IS NULL AND n.created_at >= me.created_at)
        ORDER BY n.created_at DESC
        LIMIT 50`;

      return res.json({
        success: true,
        items: rows.map((r) => ({
          id: String(r.id),
          type: TYPES.has(r.type) ? r.type : "system",
          title: r.title,
          body: r.body,
          route: ALLOWED_ROUTES.has(r.route) ? r.route : undefined,
          createdAt: new Date(r.created_at).getTime(),
          read: !!r.read,
        })),
      });
    } catch (error) {
      console.error("[EcoData mobile notifications]", error.message);
      return res
        .status(500)
        .json({
          success: false,
          message: "Unable to load your notifications right now.",
        });
    }
  });

  // Mark some, or all, as read: body { "ids": ["..."] } or { "all": true }
  app.post("/api/mobile/notifications/read", async (req, res) => {
    try {
      const { userId } = getAuth(req);
      if (!userId)
        return res
          .status(401)
          .json({ success: false, message: "Please sign in to continue." });

      if (req.body?.all === true) {
        await sql`
          INSERT INTO notification_reads (clerk_user_id, notification_id)
          SELECT ${userId}::text, n.id
          FROM notifications n
          JOIN public.ecodata_users me ON me.clerk_user_id = ${userId}
          WHERE (n.clerk_user_id = ${userId} OR (n.clerk_user_id IS NULL AND n.created_at >= me.created_at))
            AND NOT EXISTS (SELECT 1 FROM notification_reads r WHERE r.notification_id = n.id AND r.clerk_user_id = ${userId})
          ORDER BY n.created_at DESC
          LIMIT 200
          ON CONFLICT DO NOTHING`;
      } else {
        const ids = Array.isArray(req.body?.ids)
          ? req.body.ids
              .filter((x) => typeof x === "string" && UUID.test(x))
              .slice(0, 100)
          : [];
        if (ids.length) {
          await sql`
            INSERT INTO notification_reads (clerk_user_id, notification_id)
            SELECT ${userId}::text, n.id
            FROM notifications n
            JOIN public.ecodata_users me ON me.clerk_user_id = ${userId}
            WHERE n.id = ANY(${ids}::uuid[])
              AND (n.clerk_user_id = ${userId} OR (n.clerk_user_id IS NULL AND n.created_at >= me.created_at))
            ON CONFLICT DO NOTHING`;
        }
      }
      return res.json({ success: true });
    } catch (error) {
      console.error("[EcoData mobile notifications read]", error.message);
      return res
        .status(500)
        .json({
          success: false,
          message: "Unable to update your notifications right now.",
        });
    }
  });

  // ---------------- Admin ----------------

  // Send an announcement. { audience: "all" } reaches every user, { audience: "user", email } reaches one.
  app.post("/api/internal/notifications", admin, async (req, res) => {
    try {
      const title = String(req.body?.title || "").trim();
      const body = String(req.body?.body || "").trim();
      if (title.length < 3 || title.length > 80)
        return res
          .status(400)
          .json({
            success: false,
            message: "The title needs 3 to 80 characters.",
          });
      if (body.length < 3 || body.length > 400)
        return res
          .status(400)
          .json({
            success: false,
            message: "The message needs 3 to 400 characters.",
          });

      const route = req.body?.route ? String(req.body.route) : null;
      if (route && !ALLOWED_ROUTES.has(route))
        return res
          .status(400)
          .json({ success: false, message: "That screen is not available." });

      const type = TYPES.has(req.body?.type) ? req.body.type : "system";
      const by = String(req.admin?.name || "admin").slice(0, 60); // the signed-in admin, never taken from the request

      let target = null; // empty = everyone
      if (req.body?.audience === "user") {
        const email = String(req.body?.email || "")
          .trim()
          .toLowerCase();
        const [u] =
          await sql`SELECT clerk_user_id FROM public.ecodata_users WHERE lower(email) = ${email} LIMIT 1`;
        if (!u)
          return res
            .status(404)
            .json({ success: false, message: "No user has that email." });
        target = u.clerk_user_id;
      }

      const [row] = await sql`
        INSERT INTO notifications (clerk_user_id, type, title, body, route, created_by)
        VALUES (${target}, ${type}, ${title}, ${body}, ${route}, ${by})
        RETURNING id`;

      console.log(
        `[admin] notification ${String(row.id).slice(0, 8)} sent to ${target ? "one user" : "everyone"} by ${by}`,
      );

      // An empty target means every phone
      sendPush([
        { userId: target, id: String(row.id), type, title, body, route },
      ]).catch((e) => console.error("[push] send failed:", e.message));
      return res.json({ success: true, id: String(row.id) });
    } catch (error) {
      console.error("[admin] notification send failed:", error.message);
      return res
        .status(500)
        .json({ success: false, message: "Could not send the notification." });
    }
  });

  // What admins sent, with how many people have read each
  app.get("/api/internal/notifications", admin, async (req, res) => {
    try {
      const limit = Math.min(Math.max(Number(req.query.limit) || 50, 1), 100);
      const [rows, total] = await Promise.all([
        sql`
          SELECT n.id, n.type, n.title, n.body, n.route, n.created_at, n.created_by, n.clerk_user_id, u.email,
                 (SELECT COUNT(*)::int FROM notification_reads r WHERE r.notification_id = n.id) AS reads
          FROM notifications n
          LEFT JOIN public.ecodata_users u ON u.clerk_user_id = n.clerk_user_id
          WHERE n.created_by <> 'system'
          ORDER BY n.created_at DESC
          LIMIT ${limit}`,
        sql`SELECT COUNT(*)::int AS n FROM public.ecodata_users`,
      ]);

      console.log(`[admin] notifications list -> ${rows.length}`);
      return res.json({
        success: true,
        totalUsers: total[0]?.n ?? 0,
        items: rows.map((r) => ({
          id: String(r.id),
          type: r.type,
          title: r.title,
          body: r.body,
          route: r.route,
          by: r.created_by,
          audience: r.clerk_user_id ? r.email || "One user" : "Everyone",
          reads: Number(r.reads),
          at: new Date(r.created_at).getTime(),
        })),
      });
    } catch (error) {
      console.error("[admin] notifications list failed:", error.message);
      return res
        .status(500)
        .json({ success: false, message: "Could not load the notifications." });
    }
  });

  // Take one down (an admin's own notices only, never the automatic ones)
  app.delete("/api/internal/notifications/:id", admin, async (req, res) => {
    try {
      const id = String(req.params.id || "");
      if (!UUID.test(id))
        return res.status(400).json({ success: false, message: "Invalid id." });

      const r =
        await sql`DELETE FROM notifications WHERE id = ${id} AND created_by <> 'system' RETURNING id`;
      console.log(
        `[admin] notification ${id.slice(0, 8)} delete (${r.length ? "ok" : "not found"}) by ${req.admin?.name}`,
      );
      return res.status(r.length ? 200 : 404).json({
        success: r.length > 0,
        message: r.length ? undefined : "Notification not found.",
      });
    } catch (error) {
      console.error("[admin] notification delete failed:", error.message);
      return res
        .status(500)
        .json({
          success: false,
          message: "Could not delete the notification.",
        });
    }
  });
}
