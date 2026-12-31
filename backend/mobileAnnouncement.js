import sql from "./db.js";
import { forget, memo } from "./memo.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_TOTAL = 50;

const text = (v, max) => String(v ?? "").trim().slice(0, max);
const bad = (res, message, status = 400) => res.status(status).json({ success: false, message });
const ms = (d) => (d ? new Date(d).getTime() : null);

const route = (label, handler) => async (req, res) => {
  try {
    await handler(req, res);
  } catch (error) {
    console.error(`[announcements] ${label} failed:`, error.message);
    if (!res.headersSent) res.status(500).json({ success: false, message: "Something went wrong. Please try again." });
  }
};

// A link is a page on this site ("/buy") or a full https:// address. Nothing else, so no script links get through.
function cleanLink(raw) {
  const v = text(raw, 300);
  if (!v) return { value: "" };
  if (v.startsWith("/") && !v.startsWith("//")) return { value: v };
  try {
    if (new URL(v).protocol === "https:") return { value: v };
  } catch {}
  return { error: "The link must start with https:// or be a page on this site, like /buy." };
}

const toItem = (r) => ({ id: r.id, text: r.text, link: r.link, active: r.active, createdAt: ms(r.created_at) });

export function registerAnnouncementRoutes(app, { adminGuard } = {}) {
  // Public: everyone sees the active notices, signed in or not. They are read at most once a minute.
  app.get("/api/mobile/announcements", route("list", async (req, res) => {
    const rows = await memo("announcements:active", 60_000, () =>
      sql`SELECT id, text, link FROM announcements WHERE active = true ORDER BY created_at DESC LIMIT 20`,
    );
    res.set("Cache-Control", "public, max-age=60");
    res.json({ success: true, items: rows.map((r) => ({ id: r.id, text: r.text, link: r.link })) });
  }));

  // ===== Admin only =====
  if (!adminGuard) return;

  app.get("/api/internal/announcements", adminGuard, route("admin list", async (req, res) => {
    const rows = await sql`SELECT id, text, link, active, created_at FROM announcements ORDER BY created_at DESC LIMIT 100`;
    res.json({ success: true, items: rows.map(toItem) });
  }));

  app.post("/api/internal/announcements", adminGuard, route("admin create", async (req, res) => {
    const t = text(req.body?.text, 160);
    if (t.length < 3) return bad(res, "Write the notice (at least 3 characters).");
    const { error, value: link } = cleanLink(req.body?.link);
    if (error) return bad(res, error);

    const [count] = await sql`SELECT COUNT(*)::int AS n FROM announcements`;
    if (count.n >= MAX_TOTAL) return bad(res, "You have 50 notices. Delete some old ones first.");

    const [row] = await sql`INSERT INTO announcements (text, link) VALUES (${t}, ${link}) RETURNING id, text, link, active, created_at`;
    forget("announcements:active"); // the change shows at once
    res.json({ success: true, item: toItem(row) });
  }));

  // Hide or show a notice without deleting it
  app.put("/api/internal/announcements/:id", adminGuard, route("admin update", async (req, res) => {
    if (!UUID.test(req.params.id)) return bad(res, "Unknown notice.");
    if (typeof req.body?.active !== "boolean") return bad(res, "Say whether it is showing.");
    const [row] = await sql`UPDATE announcements SET active = ${req.body.active} WHERE id = ${req.params.id}::uuid RETURNING id`;
    if (!row) return bad(res, "Notice not found.", 404);
    forget("announcements:active");
    res.json({ success: true });
  }));

  app.delete("/api/internal/announcements/:id", adminGuard, route("admin delete", async (req, res) => {
    if (!UUID.test(req.params.id)) return bad(res, "Unknown notice.");
    await sql`DELETE FROM announcements WHERE id = ${req.params.id}::uuid`;
    forget("announcements:active");
    res.json({ success: true });
  }));
}