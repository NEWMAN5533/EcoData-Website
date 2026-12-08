
import { getAuth } from "@clerk/express";
import sql from "./db.js";
import { thumb } from "./mobileProfile.js";
import { requiredAdmin } from "../middleware/clerkAuth.js";

// false: every testimony waits for your approval before it appears.
// true: a verified buyer's testimony that passes the checks goes live straight away.
const AUTO_APPROVE = false;
const MIN_LEN = 20;
const MAX_LEN = 300;

// "Kwame A." is all anyone else sees.
const shortName = (r) => {
  const full = String(r.full_name || "")
    .trim()
    .split(/\s+/);

  const first = String(r.first_name || full[0] || "Member").trim();
  const last = String(r.last_name || full.slice(1).join(" ") || "").trim();

  return last ? `${first} ${last[0].toUpperCase()}.` : first;
};

// Checks the text and tidies the spaces.
function clean(raw) {
  const message = String(raw ?? "")
    .replace(/\s+/g, " ")
    .trim();

  if (message.length < MIN_LEN) {
    return { error: `Please write at least ${MIN_LEN} characters.` };
  }

  if (message.length > MAX_LEN) {
    return { error: `Please keep it under ${MAX_LEN} characters.` };
  }

  if (
    /(https?:\/\/|www\.|\b[a-z0-9-]+\.(com|net|org|gh|io|me)\b|\S+@\S+\.\S+)/i.test(
      message,
    )
  ) {
    return { error: "Please leave out links and email addresses." };
  }

  if (/\d{9,}/.test(message.replace(/[\s-]/g, ""))) {
    return { error: "Please leave out phone numbers." };
  }

  if (/(.)\1{7,}/.test(message)) {
    return { error: "Please write a real sentence." };
  }

  return { message };
}

// Only people who have really received an order may share a testimony.
async function isVerifiedBuyer(userId) {
  const rows = await sql`
    SELECT 1
    FROM orders
    WHERE clerk_user_id = ${userId}
      AND status = 'delivered'
      AND COALESCE(source, 'mobile') <> 'reward'
    LIMIT 1
  `;

  return rows.length > 0;
}

const lastSend = new Map();

export function registerMobileTestimonialRoutes(app) {
  // Public: approved testimonies for the Home screen.
  app.get("/api/mobile/testimonials", async (req, res) => {
    try {
      const rows = await sql`
        SELECT
          t.id,
          t.message,
          t.rating,
          t.approved_at,
          u.first_name,
          u.last_name,
          u.full_name,
          u.photo_url
        FROM testimonials t
        LEFT JOIN public.ecodata_users u
          ON u.clerk_user_id = t.clerk_user_id
        WHERE t.status = 'approved'
        ORDER BY t.approved_at DESC NULLS LAST
        LIMIT 20
      `;

      res.set("Cache-Control", "public, max-age=60");

      return res.json({
        success: true,
        items: rows.map((r) => ({
          id: String(r.id),
          name: shortName(r),
          message: r.message,
          rating: Number(r.rating),
          photo: thumb(r.photo_url, 320),
          at: r.approved_at ? new Date(r.approved_at).getTime() : null,
        })),
      });
    } catch (error) {
      console.error("[EcoData mobile testimonials]", error.message);

      return res.status(500).json({
        success: false,
        message: "Unable to load testimonials right now.",
      });
    }
  });

  // Signed-in user: retrieve their testimony and eligibility.
  app.get("/api/mobile/testimonials/mine", async (req, res) => {
    try {
      const { userId } = getAuth(req);

      if (!userId) {
        return res.status(401).json({
          success: false,
          message: "Please sign in to continue.",
        });
      }

      const [mine, eligible] = await Promise.all([
        sql`
          SELECT message, rating, status, updated_at
          FROM testimonials
          WHERE clerk_user_id = ${userId}
          LIMIT 1
        `,
        isVerifiedBuyer(userId),
      ]);

      return res.json({
        success: true,
        eligible,
        mine: mine[0]
          ? {
              message: mine[0].message,
              rating: Number(mine[0].rating),
              status: mine[0].status,
              updatedAt: new Date(mine[0].updated_at).getTime(),
            }
          : null,
      });
    } catch (error) {
      console.error(
        "[EcoData mobile testimonials mine]",
        error.message,
      );

      return res.status(500).json({
        success: false,
        message: "Unable to load your testimony right now.",
      });
    }
  });

  // Signed-in verified buyer: submit or replace their own testimony.
  app.post("/api/mobile/testimonials", async (req, res) => {
    try {
      const { userId } = getAuth(req);

      if (!userId) {
        return res.status(401).json({
          success: false,
          message: "Please sign in to continue.",
        });
      }

      if (Date.now() - (lastSend.get(userId) || 0) < 30_000) {
        return res.status(429).json({
          success: false,
          message: "Please wait a little before sending again.",
        });
      }

      const rating = Number(req.body?.rating);

      if (!Number.isInteger(rating) || rating < 1 || rating > 5) {
        return res.status(400).json({
          success: false,
          message: "Choose a rating from 1 to 5 stars.",
        });
      }

      const cleaned = clean(req.body?.message);

      if (cleaned.error) {
        return res.status(400).json({
          success: false,
          message: cleaned.error,
        });
      }

      if (!(await isVerifiedBuyer(userId))) {
        return res.status(403).json({
          success: false,
          message: "Make your first purchase to share your experience.",
        });
      }

      if (lastSend.size > 5000) {
        lastSend.clear();
      }

      lastSend.set(userId, Date.now());

      // Editing a testimony sends it back for approval.
      const status = AUTO_APPROVE ? "approved" : "pending";

      const [row] = await sql`
        INSERT INTO testimonials (
          clerk_user_id,
          message,
          rating,
          status,
          approved_at
        )
        VALUES (
          ${userId},
          ${cleaned.message},
          ${rating},
          ${status},
          ${status === "approved" ? new Date().toISOString() : null}
        )
        ON CONFLICT (clerk_user_id) DO UPDATE
        SET
          message = EXCLUDED.message,
          rating = EXCLUDED.rating,
          status = EXCLUDED.status,
          approved_at = EXCLUDED.approved_at,
          updated_at = NOW()
        RETURNING status
      `;

      return res.json({
        success: true,
        status: row.status,
      });
    } catch (error) {
      console.error(
        "[EcoData mobile testimonials send]",
        error.message,
      );

      return res.status(500).json({
        success: false,
        message: "Could not send your testimony. Please try again.",
      });
    }
  });

  // Signed-in user: remove their own testimony.
  app.delete("/api/mobile/testimonials/mine", async (req, res) => {
    try {
      const { userId } = getAuth(req);

      if (!userId) {
        return res.status(401).json({
          success: false,
          message: "Please sign in to continue.",
        });
      }

      await sql`
        DELETE FROM testimonials
        WHERE clerk_user_id = ${userId}
      `;

      return res.json({ success: true });
    } catch (error) {
      console.error(
        "[EcoData mobile testimonials remove]",
        error.message,
      );

      return res.status(500).json({
        success: false,
        message: "Could not remove your testimony. Please try again.",
      });
    }
  });

  // ADMIN: list testimonies by status.
  // Access is protected by the existing admin middleware.
  app.get(
    "/api/internal/testimonials",
    requiredAdmin,
    async (req, res) => {
      try {
        const status = ["pending", "approved", "rejected"].includes(
          String(req.query.status),
        )
          ? String(req.query.status)
          : "pending";

        const rows = await sql`
          SELECT
            t.id,
            t.message,
            t.rating,
            t.status,
            t.created_at,
            t.updated_at,
            u.full_name,
            u.email,
            u.photo_url
          FROM testimonials t
          LEFT JOIN public.ecodata_users u
            ON u.clerk_user_id = t.clerk_user_id
          WHERE t.status = ${status}
          ORDER BY t.updated_at DESC
          LIMIT 100
        `;

        return res.json({
          success: true,
          items: rows.map((r) => ({
            id: String(r.id),
            name: r.full_name || "Member",
            email: r.email,
            rating: Number(r.rating),
            message: r.message,
            status: r.status,
            photo: thumb(r.photo_url, 160),
            at: new Date(r.updated_at).getTime(),
          })),
        });
      } catch (error) {
        console.error(
          "[EcoData internal testimonials list]",
          error.message,
        );

        return res.status(500).json({
          success: false,
          message: "Unable to load testimonials.",
        });
      }
    },
  );

  // ADMIN: approve or reject a testimony.
  // Request body: { "action": "approve" } or { "action": "reject" }
  app.post(
    "/api/internal/testimonials/:id/review",
    requiredAdmin,
    async (req, res) => {
      try {
        const id = String(req.params.id || "");

        if (!/^[0-9a-f-]{36}$/i.test(id)) {
          return res.status(400).json({
            success: false,
            message: "Invalid id.",
          });
        }

        const action =
          req.body?.action === "approve"
            ? "approved"
            : req.body?.action === "reject"
              ? "rejected"
              : null;

        if (!action) {
          return res.status(400).json({
            success: false,
            message: 'Use "approve" or "reject".',
          });
        }

        const rows = await sql`
          UPDATE testimonials
          SET
            status = ${action},
            approved_at = ${
              action === "approved" ? new Date().toISOString() : null
            },
            updated_at = NOW()
          WHERE id = ${id}
          RETURNING id
        `;

        return res
          .status(rows.length ? 200 : 404)
          .json({
            success: rows.length > 0,
            status: action,
          });
      } catch (error) {
        console.error(
          "[EcoData internal testimonials review]",
          error.message,
        );

        return res.status(500).json({
          success: false,
          message: "Unable to update testimony status.",
        });
      }
    },
  );
}
