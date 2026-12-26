import crypto from "node:crypto";
import { getAuth } from "@clerk/express";
import sql from "./db.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PHONE = /^0\d{9}$/;
const MOMO = ["mtn", "telecel", "airteltigo"];
const PARTNER_STATUSES = [
  "new",
  "reviewing",
  "approved",
  "on_hold",
  "rejected",
];
const SERVICE_STATUSES = [
  "new",
  "contacted",
  "quoted",
  "in_progress",
  "completed",
  "cancelled",
];

const text = (v, max) =>
  String(v ?? "")
    .trim()
    .slice(0, max);
const bad = (res, message, status = 400) =>
  res.status(status).json({ success: false, message });
const makeRef = (prefix) =>
  `${prefix}${Date.now().toString(36).toUpperCase()}${crypto.randomBytes(2).toString("hex").toUpperCase()}`;
const ms = (d) => (d ? new Date(d).getTime() : null);

// A hash of the visitor's network address: enough to slow a flood, without keeping the address itself
const ipHash = (req) => {
  const raw = String(req.headers["x-forwarded-for"] || req.ip || "")
    .split(",")[0]
    .trim();
  return crypto
    .createHash("sha256")
    .update(`${process.env.IP_HASH_SALT || "ecodata"}:${raw}`)
    .digest("hex")
    .slice(0, 32);
};

const route = (label, handler) => async (req, res) => {
  try {
    await handler(req, res);
  } catch (error) {
    console.error(`[requests] ${label} failed:`, error.message);
    if (!res.headersSent)
      res
        .status(500)
        .json({
          success: false,
          message: "Something went wrong. Please try again.",
        });
  }
};

// ---- partnership applications ----
function cleanApplication(b = {}) {
  const v = {
    business: text(b.business, 80),
    person: text(b.person, 80),
    phone: text(b.phone, 10),
    email: text(b.email, 100),
    region: text(b.region, 40),
    city: text(b.city, 60),
    address: text(b.address, 200),
    category: text(b.category, 60),
    about: text(b.about, 500),
    link: text(b.link, 200),
    coverage: b.coverage === "some" ? "some" : "all",
    regions: (Array.isArray(b.regions) ? b.regions : [])
      .map((r) => text(r, 40))
      .filter(Boolean)
      .slice(0, 16),
    how: text(b.how, 120),
    speed: text(b.speed, 40),
    momoNetwork: text(b.momoNetwork, 20).toLowerCase(),
    momoNumber: text(b.momoNumber, 10),
    momoName: text(b.momoName, 80),
    proof: text(b.proof, 200),
    proofNote: text(b.proofNote, 150),
  };
  if (v.business.length < 2)
    return { error: "Enter your business or seller name." };
  if (v.person.length < 3) return { error: "Enter your name." };
  if (!PHONE.test(v.phone))
    return { error: "Enter a 10-digit phone number starting with 0." };
  if (v.email && !/^\S+@\S+\.\S+$/.test(v.email))
    return { error: "Enter a valid email, or leave it empty." };
  if (v.region.length < 3 || v.city.length < 2 || v.address.length < 5)
    return {
      error:
        "Add your business location: region, town and an address or landmark.",
    };
  if (!v.category) return { error: "Choose what you sell." };
  if (v.about.length < 20)
    return { error: "Tell us a little more about what you sell." };
  if (v.coverage === "some" && !v.regions.length)
    return { error: "Choose the regions you deliver to." };
  if (v.how.length < 3 || !v.speed)
    return { error: "Tell us how you deliver, and how long it takes." };
  if (
    !MOMO.includes(v.momoNetwork) ||
    !PHONE.test(v.momoNumber) ||
    v.momoName.length < 3
  )
    return { error: "Add your MoMo network, number and registered name." };
  if (!v.proof) return { error: "Choose the proof of delivery you can send." };
  if (b.agree !== true)
    return { error: "Please accept the partnership terms." };
  return { value: v };
}

const toApplication = (r) => ({
  id: r.id,
  reference: r.reference,
  business: r.business,
  person: r.person,
  phone: r.phone,
  email: r.email,
  region: r.region,
  city: r.city,
  address: r.address,
  category: r.category,
  about: r.about,
  link: r.link,
  coverage: r.coverage,
  regions: r.regions ?? [],
  howDeliver: r.how_deliver,
  deliveryTime: r.delivery_time,
  momoNetwork: r.momo_network,
  momoNumber: r.momo_number,
  momoName: r.momo_name,
  proof: r.proof,
  proofNote: r.proof_note,
  status: r.status,
  adminNote: r.admin_note,
  linkedAccount: !!r.clerk_user_id,
  createdAt: ms(r.created_at),
});

// ---- service requests ----
function cleanRequest(b = {}) {
  const v = {
    kind: b.kind === "physical" || b.kind === "digital" ? b.kind : "",
    service: text(b.service, 60),
    details: text(b.details, 800),
    budget: text(b.budget, 40),
    urgency: text(b.urgency, 40),
    link: text(b.link, 200),
    name: text(b.name, 80),
    phone: text(b.phone, 10),
    region: text(b.region, 40),
    city: text(b.city, 60),
    address: text(b.address, 200),
  };
  if (!v.kind) return { error: "Choose physical or digital." };
  if (v.service.length < 3) return { error: "Choose the service you need." };
  if (v.details.length < 20)
    return { error: "Describe what you need (at least 20 characters)." };
  if (v.name.length < 3) return { error: "Enter your name." };
  if (!PHONE.test(v.phone))
    return { error: "Enter a 10-digit phone number starting with 0." };
  if (
    v.kind === "physical" &&
    (v.region.length < 3 || v.city.length < 2 || v.address.length < 5)
  ) {
    return {
      error: "Add where the work is: region, town and an address or landmark.",
    };
  }
  return { value: v };
}

const toRequest = (r) => ({
  id: r.id,
  reference: r.reference,
  kind: r.kind,
  service: r.service,
  details: r.details,
  budget: r.budget,
  urgency: r.urgency,
  link: r.link,
  name: r.name,
  phone: r.phone,
  region: r.region,
  city: r.city,
  address: r.address,
  userEmail: r.user_email ?? "",
  userName: r.user_name ?? "",
  status: r.status,
  adminNote: r.admin_note,
  createdAt: ms(r.created_at),
});

export function registerRequestRoutes(app, { adminGuard } = {}) {
  // ===== Open to everyone: a partnership application =====
  app.post(
    "/api/mobile/partner/apply",
    route("partner apply", async (req, res) => {
      // A hidden field that people never see. Only bots fill it, so they are told it worked.
      if (text(req.body?.contactMe, 50))
        return res.json({ success: true, reference: makeRef("PA") });

      const { error, value: v } = cleanApplication(req.body);
      if (error) return bad(res, error);

      const hash = ipHash(req);
      const [recent] =
        await sql`SELECT COUNT(*)::int AS n FROM partner_applications WHERE ip_hash = ${hash} AND created_at > NOW() - INTERVAL '1 hour'`;
      if (recent.n >= 5)
        return bad(
          res,
          "Too many applications from this connection. Please try again later.",
          429,
        );

      // The same number twice in a day is a double tap: give back the first reference
      const [same] =
        await sql`SELECT reference FROM partner_applications WHERE phone = ${v.phone} AND created_at > NOW() - INTERVAL '24 hours' ORDER BY created_at DESC LIMIT 1`;
      if (same)
        return res.json({
          success: true,
          reference: same.reference,
          duplicate: true,
        });

      const { userId } = getAuth(req); // an account is optional here
      const reference = makeRef("PA");
      await sql`
      INSERT INTO partner_applications
        (reference, clerk_user_id, business, person, phone, email, region, city, address, category, about, link,
         coverage, regions, how_deliver, delivery_time, momo_network, momo_number, momo_name, proof, proof_note, ip_hash)
      VALUES
        (${reference}, ${userId ?? null}, ${v.business}, ${v.person}, ${v.phone}, ${v.email}, ${v.region}, ${v.city}, ${v.address}, ${v.category}, ${v.about}, ${v.link},
         ${v.coverage}, ${v.regions}::text[], ${v.how}, ${v.speed}, ${v.momoNetwork}, ${v.momoNumber}, ${v.momoName}, ${v.proof}, ${v.proofNote}, ${hash})`;
      res.json({ success: true, reference });
    }),
  );

  // ===== Signed-in people: ask for a service, and see their own requests =====
  app.post(
    "/api/mobile/service-requests",
    route("service request", async (req, res) => {
      const { userId } = getAuth(req);
      if (!userId) return bad(res, "Please sign in to continue.", 401);

      const { error, value: v } = cleanRequest(req.body);
      if (error) return bad(res, error);

      const [today] =
        await sql`SELECT COUNT(*)::int AS n FROM service_requests WHERE clerk_user_id = ${userId} AND created_at > NOW() - INTERVAL '24 hours'`;
      if (today.n >= 5)
        return bad(
          res,
          "You have sent several requests today. We will contact you about them first.",
          429,
        );

      const reference = makeRef("SR");
      await sql`
      INSERT INTO service_requests (reference, clerk_user_id, kind, service, details, budget, urgency, link, name, phone, region, city, address)
      VALUES (${reference}, ${userId}, ${v.kind}, ${v.service}, ${v.details}, ${v.budget}, ${v.urgency}, ${v.link}, ${v.name}, ${v.phone}, ${v.region}, ${v.city}, ${v.address})`;
      res.json({ success: true, reference });
    }),
  );

  app.get(
    "/api/mobile/service-requests",
    route("my requests", async (req, res) => {
      const { userId } = getAuth(req);
      if (!userId) return bad(res, "Please sign in to continue.", 401);
      const rows =
        await sql`SELECT reference, kind, service, status, created_at FROM service_requests WHERE clerk_user_id = ${userId} ORDER BY created_at DESC LIMIT 30`;
      res.json({
        success: true,
        requests: rows.map((r) => ({
          reference: r.reference,
          kind: r.kind,
          service: r.service,
          status: r.status,
          createdAt: ms(r.created_at),
        })),
      });
    }),
  );

  // ===== Admin only. The same guard as the other /api/internal routes, so the big dashboard can call these too. =====
  if (!adminGuard) return;

  app.get(
    "/api/internal/requests/summary",
    adminGuard,
    route("summary", async (req, res) => {
      const [p] =
        await sql`SELECT COUNT(*) FILTER (WHERE status = 'new')::int AS fresh, COUNT(*)::int AS total FROM partner_applications`;
      const [s] =
        await sql`SELECT COUNT(*) FILTER (WHERE status = 'new')::int AS fresh, COUNT(*)::int AS total FROM service_requests`;
      res.json({ success: true, partners: p, services: s });
    }),
  );

  app.get(
    "/api/internal/partner-applications",
    adminGuard,
    route("admin partners", async (req, res) => {
      const status = PARTNER_STATUSES.includes(String(req.query.status))
        ? String(req.query.status)
        : "all";
      const rows =
        await sql`SELECT * FROM partner_applications WHERE (${status} = 'all' OR status = ${status}) ORDER BY created_at DESC LIMIT 200`;
      res.json({ success: true, applications: rows.map(toApplication) });
    }),
  );

  app.put(
    "/api/internal/partner-applications/:id",
    adminGuard,
    route("admin partner update", async (req, res) => {
      if (!UUID.test(req.params.id)) return bad(res, "Unknown application.");
      const status = String(req.body?.status || "");
      if (!PARTNER_STATUSES.includes(status))
        return bad(res, "Unknown status.");
      const note =
        req.body?.adminNote === undefined
          ? null
          : text(req.body.adminNote, 500);
      const [row] =
        await sql`UPDATE partner_applications SET status = ${status}, admin_note = COALESCE(${note}, admin_note), updated_at = NOW()
                            WHERE id = ${req.params.id}::uuid RETURNING *`;
      if (!row) return bad(res, "Application not found.", 404);
      res.json({ success: true, application: toApplication(row) });
    }),
  );

  app.get(
    "/api/internal/service-requests",
    adminGuard,
    route("admin services", async (req, res) => {
      const status = SERVICE_STATUSES.includes(String(req.query.status))
        ? String(req.query.status)
        : "all";
      const kind = ["physical", "digital"].includes(String(req.query.kind))
        ? String(req.query.kind)
        : "all";
      const rows = await sql`
      SELECT r.*, u.email AS user_email, u.full_name AS user_name
      FROM service_requests r
      LEFT JOIN public.ecodata_users u ON u.clerk_user_id = r.clerk_user_id
      WHERE (${status} = 'all' OR r.status = ${status}) AND (${kind} = 'all' OR r.kind = ${kind})
      ORDER BY r.created_at DESC LIMIT 200`;
      res.json({ success: true, requests: rows.map(toRequest) });
    }),
  );

  app.put(
    "/api/internal/service-requests/:id",
    adminGuard,
    route("admin service update", async (req, res) => {
      if (!UUID.test(req.params.id)) return bad(res, "Unknown request.");
      const status = String(req.body?.status || "");
      if (!SERVICE_STATUSES.includes(status))
        return bad(res, "Unknown status.");
      const note =
        req.body?.adminNote === undefined
          ? null
          : text(req.body.adminNote, 500);
      const [row] =
        await sql`UPDATE service_requests SET status = ${status}, admin_note = COALESCE(${note}, admin_note), updated_at = NOW()
                            WHERE id = ${req.params.id}::uuid RETURNING *`;
      if (!row) return bad(res, "Request not found.", 404);
      res.json({ success: true, request: toRequest(row) });
    }),
  );
}
