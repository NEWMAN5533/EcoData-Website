import { clerkClient, getAuth } from "@clerk/express";

// ADMIN_EMAILS on Render: emails separated by commas, any spacing or capitals
const adminList = () =>
  new Set(
    String(process.env.ADMIN_EMAILS || "")
      .split(/[,;\s]+/)
      .map((e) => e.trim().toLowerCase())
      .filter(Boolean),
  );

const mask = (e) => String(e).replace(/^(.{1,2}).*(@.*)$/, "$1***$2");
const where = (req) => `${req.method} ${req.originalUrl.split("?")[0]}`;

const TTL = 5 * 60_000; // Clerk is asked again after 5 minutes
const cache = new Map(); // userId -> { email, name, at }

// Lets the request through only for a signed-in user with a verified email in ADMIN_EMAILS
export async function requireAdminEmail(req, res, next) {
  try {
    const { userId } = getAuth(req);
    if (!userId) {
      console.warn(`[admin] ${where(req)} refused: not signed in`);
      return res
        .status(401)
        .json({
          success: false,
          message: "Please sign in with your admin account.",
        });
    }

    const list = adminList();
    if (list.size === 0) {
      console.error(
        "[admin] ADMIN_EMAILS is not set on this server, so every admin request is refused",
      );
      return res
        .status(403)
        .json({
          success: false,
          message: "Admin access is not set up on the server.",
        });
    }

    let hit = cache.get(userId);
    if (!hit || Date.now() - hit.at > TTL) {
      const user = await clerkClient.users.getUser(userId);

      // Only addresses Clerk has verified count, so nobody can claim an admin email by typing it in
      const verified = (user.emailAddresses || [])
        .filter((e) => e.verification?.status === "verified")
        .map((e) => String(e.emailAddress).toLowerCase());

      const email = verified.find((e) => list.has(e)) || null;
      const name =
        [user.firstName, user.lastName].filter(Boolean).join(" ") ||
        email ||
        "admin";

      if (cache.size > 500) cache.clear();
      hit = { email, name, at: Date.now() };
      cache.set(userId, hit);
    }

    if (!hit.email) {
      console.warn(
        `[admin] ${where(req)} refused: user ...${userId.slice(-6)} has no verified email in ADMIN_EMAILS`,
      );
      return res
        .status(403)
        .json({ success: false, message: "This account is not an admin." });
    }

    console.log(`[admin] ${where(req)} ok (${mask(hit.email)})`);
    req.admin = { userId, email: hit.email, name: hit.name };
    return next();
  } catch (error) {
    console.error(
      `[admin] ${where(req)} could not check the admin:`,
      error.message,
    );
    return res
      .status(503)
      .json({
        success: false,
        message: "Could not check admin access right now.",
      });
  }
}

// Lets the dashboard page ask "am I an admin?" before it loads anything
export function registerAdminDiagnostics(app) {
  app.get("/api/internal/me", requireAdminEmail, (req, res) =>
    res.json({ success: true, name: req.admin.name, email: req.admin.email }),
  );
}

// An admin request to a route that does not exist is logged and answered in JSON.
// Register this LAST, just above app.listen(...)
export function registerAdminNotFound(app) {
  app.use("/api/internal", (req, res) => {
    console.warn(`[admin] no such route: ${where(req)}`);
    return res
      .status(404)
      .json({
        success: false,
        message: "No such admin route on the mobile server.",
      });
  });
}
