import { getAuth } from "@clerk/express";
import sql from "./db.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function registerMobileOrderActionRoutes(app) {
  // Takes a finished order off the buyer's list. The record itself is kept.
  app.delete("/api/mobile/orders/:id", async (req, res) => {
    try {
      const { userId } = getAuth(req);
      if (!userId)
        return res
          .status(401)
          .json({ success: false, message: "Please sign in to continue." });

      const id = String(req.params.id || "");
      if (!UUID.test(id))
        return res
          .status(400)
          .json({ success: false, message: "Unknown order." });

      const done = await sql`
        UPDATE orders SET hidden_at = NOW(), updated_at = NOW()
        WHERE id = ${id} AND clerk_user_id = ${userId} AND hidden_at IS NULL
          AND status IN ('delivered', 'failed', 'refunded')
        RETURNING id`;
      if (done.length) return res.json({ success: true });

      const [o] =
        await sql`SELECT status, hidden_at FROM orders WHERE id = ${id} AND clerk_user_id = ${userId} LIMIT 1`;
      if (!o)
        return res
          .status(404)
          .json({ success: false, message: "Order not found." });
      if (o.hidden_at) return res.json({ success: true }); // already removed
      return res
        .status(409)
        .json({
          success: false,
          message:
            "Only finished orders can be removed. This one is still being processed.",
        });
    } catch (error) {
      console.error("[orders] remove failed:", error.message);
      return res
        .status(500)
        .json({
          success: false,
          message: "Could not remove the order right now.",
        });
    }
  });
}
