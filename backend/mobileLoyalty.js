import { getAuth } from "@clerk/express";
import sql from "./db.js";
import crypto from "node:crypto";
import { Network } from "node:inspector/promises";
import { every } from "./scheduler.js";

export const POINTS_PER_GB = 0.5; // 1GB = 0.5, 2GB = 1, and so on
export const GOAL = 1000; // points needed for the loyalty giveaway
export const REWARD_GB = 10;

// Only orders created from this moment earn points.
// Use "2000-01-01T00:00:00Z" to also count every order that was delivered before today.
const LOYALTY_START = "2026-11-28T00:00:00Z";


let lastRun = 0;
let busy = false;

// Gives points for every delivered order that has not earned any yet.
// One statement does the ledger and the balance together, so they can never disagree.
export async function awardLoyalty({ force = false } = {}) {
  if (busy || (!force && Date.now() - lastRun < 15_000)) return []; // at most once every 15 seconds
  busy = true;
  try {
    const rows = await sql`
      WITH eligible AS (
        SELECT s.id, s.clerk_user_id, s.gb
        FROM (
          SELECT o.id, o.clerk_user_id, o.created_at,
                 NULLIF(substring(o.size from '[0-9]+(?:[.][0-9]+)?'), '')::numeric AS gb
          FROM orders o
          WHERE o.status = 'delivered'
            AND COALESCE(o.source, 'mobile') <> 'reward'
            AND o.created_at >= ${LOYALTY_START}::timestamptz
        ) s
        WHERE s.gb > 0
          AND NOT EXISTS (SELECT 1 FROM loyalty_ledger l WHERE l.order_id = s.id)
        ORDER BY s.created_at
        LIMIT 500
      ),
      added AS (
        INSERT INTO loyalty_ledger (clerk_user_id, order_id, gb, points)
        SELECT e.clerk_user_id, e.id, e.gb, ROUND(e.gb * ${POINTS_PER_GB}::numeric, 2)
        FROM eligible e
        ON CONFLICT (order_id) DO NOTHING
        RETURNING clerk_user_id, points
      ),
      totals AS (
        SELECT clerk_user_id, SUM(points) AS pts FROM added GROUP BY clerk_user_id
      )
      UPDATE public.ecodata_users u
      SET loyalty_points = COALESCE(u.loyalty_points, 0) + t.pts, updated_at = NOW()
      FROM totals t
      WHERE u.clerk_user_id = t.clerk_user_id
      RETURNING u.clerk_user_id, u.loyalty_points`;
    return rows.map((r) => ({
      clerkId: r.clerk_user_id,
      points: Number(r.loyalty_points),
    }));
  } finally {
    lastRun = Date.now();
    busy = false;
  }
}


const MTN_PREFIXES = ["024", "025", "053", "054", "055", "059"];
const isMtn = (p) => /^\d{9}$/.test(String(p)) && MTN_PREFIXES.includes(String(p).slice(0, 3));

// Takes 1000 points and create the giveaway in one statement, so the same can never be use twice
async function startRedemption(clerkId) {
  const rows = await sql`
  WITH took AS (
  UPDATE public.ecodata_users
  SET loyalty_points = loyalty_points - ${GOAL}, update_at = NOW()
  WHERE clerk_user_id = ${clerkId} AND loyalty_points >= ${GOAL}
  RETURNING clerk_user_id
  )
  INSERT INTO loyalty_redemptions (clerk_user_id, gb, status)
  SELECT clerk_user_id, ${REWARD_GB}, 'pending' FROM took
  RETURNING id
  `;
  return rows[0]?.id ?? null;
}

// Everyone at 1000 points get a giveaway
async function createDue() {
  const due = await sql`
  SELECT clerk_user_id FROM public.ecodata_users 
  WHERE loyalty_points >= ${GOAL} LIMIT 50
  `;
  for (const u of due) {
    for (let i = 0; i < 5; i++) {
      if (!(await startRedemption(u.clerk_user_id))) break;
    }
  }
}


// Places the 10GB on the normal 
async function sendReward(r, phone, placeLine) {
  const ref = "LYL" + String(r.id).replace(/-/g, "").slice(0, 20).toUpperCase(); // fixed for the giveaway
  const size = `${r.gb}GB`;
  const line = { package: "normal", Network: "mtn", size, phone, price: 0 };

  // Only the call that creates this may place the order
  const made = await sql`
  INSERT INTO checkouts (reference, clerk_user_id, lines, amount, refund_due, kind, created_at, updated_at)
  VALUES (${ref}, ${r.clerk_user_id}, ${JSON.stringify([line])}::jsonb, 0, 'processing', 0, 'reward', NOW(), NOW())
  ON CONFLICT (reference) DO NOTHING
  RETURNING reference
  `;

  if (!made.length) {
    // An earlier attempt exists.
    const [c] = await sql`
    SELECT status FROM checkouts WHERE reference = ${ref}
    `;
    const st = c?.status === "fulfilled" ? "placed" : "review";
    await sql `
    UPDATE loyalty_redemptions SET status = ${st}, reward_ref = ${ref} WHERE id = ${r.id}
    `;
    return st;
  }

  try{
    await sql`
    INSERT INTO orders (id, clerk_user_id, checkout_ref, line_no, package_name, vendor, network, size, price, phone, payment_ref, source, status, created_at)
    VALUES (${crypto.randomUUID()}, ${r.clerk_user_id}, ${ref}, 1, 'normal', 'mtn_data_normal_delivery', 'datamart',
    'mtn', ${size}, 0, ${phone}, ${ref}, 'reward', 'processing', NOW())
    ON CONFLICT (checkout_ref, line_no) DO NOTHING `;

    // function that places....
    const saved = await placeLine({ checkoutReference: ref, lineNo: 1, line });

    const st = String(saved?.status || "processing");
    if (["failed", "refunded", "review"].includes(st)) throw new Error(`Vendor status ${st}`);

    await sql`
    UPDATE checkouts SET status = 'fulfilled', updated_at = NOW()
    WHERE reference = ${ref}`;
    await sql`
    UPDATE loyalty_redemptions SET status = 'placed', reward_ref = ${ref}, placed_at = NOW() WHERE id = ${r.id}`;
    return "placed";
  } catch (error) {
    console.error(`[loyalty] could not place ${ref}:`, error.message);
    await sql`
    UPDATE orderS SET status = 'review', updated_at = NOW() WHERE reference = ${ref} AND line_no = 1
    `.catch(() => { });
    await sql`
    UPDATE checkouts SET status = 'review', updated_at = NOW() WHERE reference = ${ref}
    `.catch(() => { });
    await sql`
    UPDATE loyalty_redemptions SET status = 'review', reward_ref = ${ref} WHERE id = ${r.id}
    `.catch(() => { });
    return "review";
  }
}

// Sends every giveaway that is waiting. Only one worker can claim a giveaway.
async function processPending(placeLine) {
  // One that was claimed but never finished is checked
  await sql`
  UPDATE loyalty_redemptions SET status = 'review' WHERE status = 'sending' AND claimed_at < NOW() - INTERVAL '15 minutes'
  `;

  const claimed = await sql`
  UPDATE loyalty_redemptions SET status = 'sending', claimed_at = NOW() WHERE status = 'pending'
  AND id IN (SELECT id FROM loyalty_redemptions WHERE status = 'pending' ORDER BY created_at LIMIT 10)
  RETURNING id, clerk_user_id, gb
  `;

  for (const r of claimed) {
    const [u] = await sql`
    SELECT phone FROM public.ecodata_users WHERE clerk_user_id = ${r.clerk_user_id} LIMIT 1 `;
    const phone = String(u?.phone || "").trim();
    if (!isMtn(phone)) {
      await sql`
      UPDATE loyalty_redemptions SET status = 'needs_number' WHERE id = ${r.id}
      `; // The profile card ask for a number
      continue;
    }
    await sendReward(r, phone, placeLine);
  }
}

// A user with no MTN number adds one. and the giveaway is sent
export async function claimLoyaltyReward(userId, phone, placeLine) {
  if (!isMtn(phone)) return { ok: false, invalid: true, message: "Enter an MTN number to receive the reward." };

  const [r] = await sql`
  UPDATE loyalty_redemptions SET status = 'sending', claimed_at
= NOW() WHERE status = 'needs_number'
AND id = (SELECT id FROM loyalty_redemptions WHERE clerk_user_id = ${userId} AND status = 'needs_number' ORDER BY created_at LIMIT 1) RETURNING id, clerk_user_id, gb`;
  if (!r) return { ok: false, invalid: true, message: "There is no reward waiting for you." };

  const status = await sendReward(r, phone, placeLine);
  return {
    ok: status === "placed",
    status,
    message: status === "placed" ? "Your reward is on its way." : "We could not place it yet. We will check it for you.",
  };
}


// Awards points, then (piece 3) sends any 5GB reward that is due
export async function runLoyalty(placeLine) {
  const touched = await awardLoyalty();
  // PIECE 3: sending the 5GB reward goes here
  await createDue(); // Anyone at 1000 points or more
  await processPending(placeLine); // Sends it
  return touched;
}

export function registerMobileLoyaltyRoutes(app, { placeLine }) {
  // The Profile card: points, the goal, recent points and any reward in progress
  app.get("/api/mobile/loyalty", async (req, res) => {
    try {
      const { userId } = getAuth(req);
      if (!userId)
        return res
          .status(401)
          .json({ success: false, message: "Please sign in to continue." });

      // Give out any points that are due. This never holds the screen up for more than 3 seconds.
      await Promise.race([
        runLoyalty(placeLine).catch((e) =>
          console.error("[loyalty] run failed:", e.message),
        ),
        new Promise((r) => setTimeout(r, 3000)),
      ]);

      const [u, recent, reward] = await Promise.all([
        sql`SELECT COALESCE(loyalty_points, 0) AS points FROM public.ecodata_users WHERE clerk_user_id = ${userId} LIMIT 1`,
        sql`SELECT gb, points, created_at FROM loyalty_ledger WHERE clerk_user_id = ${userId} ORDER BY created_at DESC LIMIT 5`,
        sql`SELECT gb, status, created_at FROM loyalty_redemptions
            WHERE clerk_user_id = ${userId} AND (status <> 'placed' OR placed_at > NOW() - INTERVAL '3 days')
            ORDER BY created_at DESC LIMIT 1`,
      ]);

      return res.json({
        success: true,
        points: Number(u[0]?.points || 0),
        goal: GOAL,
        perGb: POINTS_PER_GB,
        rewardGb: REWARD_GB,
        recent: recent.map((r) => ({
          gb: Number(r.gb),
          points: Number(r.points),
          at: new Date(r.created_at).getTime(),
        })),
        reward: reward[0]
          ? {
              gb: Number(reward[0].gb),
              status: reward[0].status === "sending" ? "pending" : reward[0].status,
              at: new Date(reward[0].created_at).getTime(),
            }
          : null,
      });
    } catch (error) {
      console.error("[EcoData mobile loyalty]", error.message);
      return res
        .status(500)
        .json({
          success: false,
          message: "Unable to load your loyalty points right now.",
        });
    }
  });

  // PIECE 3: the claim route goes here
  app.post("/api/mobile/loyalty/claim", async (req, res) => {
    try {
      const { userId } = getAuth(req);
      if (!userId) return res.status(401).json({
        success: false,
        message: "Please sign in to continue."
      });
      const out = await claimLoyaltyReward(userId, String(req.body?.phone || "").trim(), placeLine);
      return res.status(out.invalid ? 400 : 200).json({
        success: !!out.ok, status: out.status ?? null, message: out.message
      });
    } catch (error) {
      console.error("[EcoData mobile loyalty claim]", error.message);
      return res.status(500).json({
        success: false, message: "Unable to place the reward right now."
      });
    }
  })

}

export function startLoyalty(placeLine) {
  const tick = () => runLoyalty(placeLine).catch((e) => console.error("[loyalty] run failed:", e.message));
  setTimeout(tick, 45_000); // soon after the server starts
  every("loyalty", tick, 20 * 60_000);
}
