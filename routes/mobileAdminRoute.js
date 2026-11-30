import express from "express";
// import { requireAdmin } from "../middleware/auth.js"; // your dashboard's own admin login check

const mobileAdmin = express.Router();
const BASE = process.env.MOBILE_API_URL;
const SECRET = process.env.MOBILE_ADMIN_SECRET;

async function forward(res, method, path, body) {
  try {
    const r = await fetch(`${BASE}${path}`, {
      method,
      headers: { "x-cron-secret": SECRET, "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
    });
    const data = await r.json().catch(() => ({}));
    res.status(r.status).json(data);
  } catch {
    res
      .status(502)
      .json({ success: false, message: "The mobile server did not answer." });
  }
}

const adminName = (req) => String(req.admin?.name || req.user?.name || "admin"); // however your dashboard names the logged-in admin

// Testimonials
mobileAdmin.get("/testimonials", requireAdmin, (req, res) =>
  forward(
    res,
    "GET",
    `/api/internal/testimonials?status=${encodeURIComponent(req.query.status || "pending")}`,
  ),
);

mobileAdmin.post("/testimonials/:id/review", requireAdmin, (req, res) =>
  forward(
    res,
    "POST",
    `/api/internal/testimonials/${encodeURIComponent(req.params.id)}/review`,
    { action: req.body?.action },
  ),
);

// Notifications
mobileAdmin.get("/notifications", requireAdmin, (req, res) =>
  forward(res, "GET", "/api/internal/notifications?limit=50"),
);

mobileAdmin.post("/notifications", requireAdmin, (req, res) =>
  forward(res, "POST", "/api/internal/notifications", {
    ...req.body,
    by: adminName(req),
  }),
); // the admin's name comes from the server, not the browser

mobileAdmin.delete("/notifications/:id", requireAdmin, (req, res) =>
  forward(
    res,
    "DELETE",
    `/api/internal/notifications/${encodeURIComponent(req.params.id)}`,
  ),
);

export default mobileAdmin;
