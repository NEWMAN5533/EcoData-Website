import express from "express";
import { requireAdminEmail } from "../backend/adminEmailAuth.js";

const mobileAdmin = express.Router();
const BASE = process.env.ECO_BASE_URL;
mobileAdmin.use(requireAdminEmail);

async function forward(res, method, path, body) {
  try {
    const r = await fetch(`${BASE}${path}`, {
      method,
      headers: { "Content-Type": "application/json" },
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
mobileAdmin.get("/testimonials", (req, res) =>
  forward(
    res,
    "GET",
    `/api/internal/testimonials?status=${encodeURIComponent(req.query.status || "pending")}`,
  ),
);

mobileAdmin.post("/testimonials/:id/review", (req, res) =>
  forward(
    res,
    "POST",
    `/api/internal/testimonials/${encodeURIComponent(req.params.id)}/review`,
    { action: req.body?.action },
  ),
);

// Notifications
mobileAdmin.get("/notifications", (req, res) =>
  forward(res, "GET", "/api/internal/notifications?limit=50"),
);

mobileAdmin.post("/notifications", (req, res) =>
  forward(res, "POST", "/api/internal/notifications", {
    ...req.body,
    by: adminName(req),
  }),
); // the admin's name comes from the server, not the browser

mobileAdmin.delete("/notifications/:id", (req, res) =>
  forward(
    res,
    "DELETE",
    `/api/internal/notifications/${encodeURIComponent(req.params.id)}`,
  ),
);

export default mobileAdmin;
