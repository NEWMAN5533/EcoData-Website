import express from "express";

const router = express.Router();

const BASE = (process.env.MOBILE_API_URL || "").replace(/\/+$/, "");
if (!BASE) console.error("[mobile-admin] MOBILE_API_URL is not set");

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Passes a request on to the mobile server with the admin's Clerk token.
// The mobile server checks the email against ADMIN_EMAILS, so no secret is kept here.
async function forward(req, res, method, path, body) {
  const started = Date.now();

  if (!BASE) {
    return res
      .status(500)
      .json({
        success: false,
        message: "The dashboard is missing MOBILE_API_URL.",
      });
  }

  // The token travels in its own header, so it cannot clash with the dashboard's own login
  const token = String(req.headers["x-clerk-token"] || "").trim();
  if (!token) {
    console.warn(
      `[mobile-admin] ${method} ${path} not sent: no x-clerk-token. The page must sign in with Clerk.`,
    );
    return res
      .status(401)
      .json({
        success: false,
        message: "Please sign in with your admin account.",
      });
  }

  try {
    const r = await fetch(`${BASE}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
    });

    const text = await r.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {}
    const ms = Date.now() - started;

    if (!r.ok) {
      console.error(
        `[mobile-admin] ${method} ${path} -> ${r.status} (${ms} ms):`,
        (text || "(empty)").slice(0, 300),
      );
      const hint =
        r.status === 401
          ? " Sign in again."
          : r.status === 403
            ? " This account is not an admin."
            : r.status === 404
              ? " The route was not found."
              : "";
      return res
        .status(r.status)
        .json({
          success: false,
          message:
            data?.message || `The mobile server answered ${r.status}.${hint}`,
        });
    }

    console.log(`[mobile-admin] ${method} ${path} -> ${r.status} (${ms} ms)`);
    return res.json(
      data ?? {
        success: false,
        message: "The mobile server answered with something that is not data.",
      },
    );
  } catch (e) {
    console.error(
      `[mobile-admin] ${method} ${path} failed after ${Date.now() - started} ms:`,
      e.cause?.code || e.name,
      e.message,
    );
    return res
      .status(502)
      .json({
        success: false,
        message: `Could not reach the mobile server (${e.cause?.code || e.name}). Check MOBILE_API_URL.`,
      });
  }
}

// Who am I? The page asks this first
router.get("/me", (req, res) => forward(req, res, "GET", "/api/internal/me"));

// Testimonials
router.get("/testimonials", (req, res) => {
  const status = ["pending", "approved", "rejected"].includes(
    String(req.query.status),
  )
    ? String(req.query.status)
    : "pending";
  return forward(
    req,
    res,
    "GET",
    `/api/internal/testimonials?status=${status}`,
  );
});

router.post("/testimonials/:id/review", (req, res) => {
  if (!UUID.test(req.params.id))
    return res.status(400).json({ success: false, message: "Invalid id." });
  const action = req.body?.action;
  if (action !== "approve" && action !== "reject") {
    return res
      .status(400)
      .json({ success: false, message: 'Use "approve" or "reject".' });
  }
  return forward(
    req,
    res,
    "POST",
    `/api/internal/testimonials/${req.params.id}/review`,
    { action },
  );
});

// Notifications
router.get("/notifications", (req, res) =>
  forward(req, res, "GET", "/api/internal/notifications?limit=50"),
);

router.post("/notifications", (req, res) => {
  // Only these fields are passed on. The sender's name comes from the signed-in admin on the mobile server.
  const { audience, email, title, body, route, type } = req.body ?? {};
  return forward(req, res, "POST", "/api/internal/notifications", {
    audience,
    email,
    title,
    body,
    route,
    type,
  });
});

router.delete("/notifications/:id", (req, res) => {
  if (!UUID.test(req.params.id))
    return res.status(400).json({ success: false, message: "Invalid id." });
  return forward(
    req,
    res,
    "DELETE",
    `/api/internal/notifications/${req.params.id}`,
  );
});

export default router;
