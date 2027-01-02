import { getAuth } from "@clerk/express";
import sql from "./db.js";

// Keep this list in step with src/constants/services.ts
const SERVICES = [
  "data",
  "partner",
  "advertise",
  "shop",
  "needsServices",
  "events",
  "livescore",
  "ebooks",
  "rentz",
];


const clean = (v) => [
  ...new Set(
    (Array.isArray(v) ? v : []).map(String).filter((s) => SERVICES.includes(s)),
  ),
];

export function registerMobilePreferenceRoutes(app, { adminGuard } = {}) {
  // Has this person answered yet, and what did they choose?
  app.get("/api/mobile/preferences", async (req, res) => {
    try {
      const { userId } = getAuth(req);
      if (!userId)
        return res
          .status(401)
          .json({ success: false, message: "Please sign in to continue." });
      const [row] =
        await sql`SELECT services FROM user_preferences WHERE clerk_user_id = ${userId} LIMIT 1`;
      return res.json({
        success: true,
        completed: !!row,
        services: row?.services ?? [],
      });
    } catch (error) {
      console.error("[preferences] read failed:", error.message);
      return res
        .status(500)
        .json({
          success: false,
          message: "Could not load your choices right now.",
        });
    }
  });

  // Saves the answer. The first save is the one that ends the question for good. Later saves change the choice.
  app.post("/api/mobile/preferences", async (req, res) => {
    try {
      const { userId } = getAuth(req);
      if (!userId)
        return res
          .status(401)
          .json({ success: false, message: "Please sign in to continue." });

      const services = clean(req.body?.services);
      if (!services.length)
        return res
          .status(400)
          .json({ success: false, message: "Choose at least one service." });

      const [row] = await sql`
        INSERT INTO user_preferences (clerk_user_id, services)
        VALUES (${userId}, ${services}::text[])
        ON CONFLICT (clerk_user_id) DO UPDATE SET services = EXCLUDED.services, updated_at = NOW()
        RETURNING services`;
      return res.json({
        success: true,
        completed: true,
        services: row.services,
      });
    } catch (error) {
      console.error("[preferences] save failed:", error.message);
      return res
        .status(500)
        .json({
          success: false,
          message: "Could not save your choice right now.",
        });
    }
  });

  // Admin only: how many people picked each service, so you can see which launch has the most interest
  if (adminGuard) {
    app.get(
      "/api/internal/preferences/summary",
      adminGuard,
      async (req, res) => {
        try {
          const [total] =
            await sql`SELECT COUNT(*)::int AS answered FROM user_preferences`;
          const interest = await sql`
          SELECT s AS service, COUNT(*)::int AS people
          FROM user_preferences, unnest(services) AS s
          GROUP BY s ORDER BY people DESC`;
          return res.json({
            success: true,
            answered: total.answered,
            interest,
          });
        } catch (error) {
          console.error("[preferences] summary failed:", error.message);
          return res
            .status(500)
            .json({ success: false, message: "Could not build the summary." });
        }
      },
    );
  }
}
