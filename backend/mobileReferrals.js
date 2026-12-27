import crypto from "node:crypto";
import { getAuth } from "@clerk/express";
import sql from "./db.js";
import { every } from "./scheduler.js";

const POINTS = Number(process.env.REFERRAL_POINTS) || 5; // for each friend whose first order is delivered
const GOAL = Number(process.env.REFERRAL_GOAL) || 100; // points needed for a reward
const REWARD_GB = Number(process.env.REFERRAL_GB) || 3;
const DAY = 86_400_000;
const MTN = ["024", "025", "053", "054", "055", "059"];
const CODE = /^[A-Z0-9]{6,12}$/;
const ALPHA = "ABCDEFGHJKMNPQRSTUVWXYZ23456789"; // no 0, O, 1, I or L: they get mixed up when typed

const text = (v, max) =>
  String(v ?? "")
    .trim()
    .slice(0, max);
const ms = (d) => (d ? new Date(d).getTime() : null);
const bad = (res, message, status = 400) =>
  res.status(status).json({ success: false, message });
const isMtn = (p) => /^0\d{9}$/.test(p) && MTN.includes(p.slice(0, 3));
const shortName = (full) => {
  const p = String(full || "")
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  return !p.length
    ? "A friend"
    : p.length > 1
      ? `${p[0]} ${p[p.length - 1][0].toUpperCase()}.`
      : p[0];
};

const route = (label, handler) => async (req, res) => {
  try {
    await handler(req, res);
  } catch (error) {
    console.error(`[referrals] ${label} failed:`, error.message);
    if (!res.headersSent)
      res
        .status(500)
        .json({
          success: false,
          message: "Something went wrong. Please try again.",
        });
  }
};
const signedIn = (req, res) => {
  const { userId } = getAuth(req);
  if (!userId)
    res
      .status(401)
      .json({ success: false, message: "Please sign in to continue." });
  return userId || null;
};

// ---- each person's code ----
const makeCode = () =>
  Array.from(crypto.randomBytes(8), (b) => ALPHA[b % ALPHA.length]).join("");

async function ensureCode(userId) {
  const [have] =
    await sql`SELECT code FROM referral_codes WHERE clerk_user_id = ${userId} LIMIT 1`;
  if (have) return have.code;
  for (let i = 0; i < 5; i++) {
    const [row] =
      await sql`INSERT INTO referral_codes (clerk_user_id, code) VALUES (${userId}, ${makeCode()}) ON CONFLICT DO NOTHING RETURNING code`;
    if (row) return row.code;
    const [again] =
      await sql`SELECT code FROM referral_codes WHERE clerk_user_id = ${userId} LIMIT 1`; // a parallel request just made it
    if (again) return again.code;
  }
  throw new Error("could not make a referral code");
}

// ---- a friend counts when their first order is DELIVERED (a bundle), or PAID (an e-book: it is delivered at once) ----
// Free reward data never counts. Pass a referrer to check only their friends, or null to check everyone.
async function completeEligible(referrerId = null) {
  const rows = await sql`
    UPDATE referrals r SET status = 'completed', points = ${POINTS}, completed_at = NOW()
    WHERE r.status = 'pending'
      AND (${referrerId}::text IS NULL OR r.referrer_id = ${referrerId})
      AND (
        EXISTS (
          SELECT 1 FROM orders o
          WHERE o.clerk_user_id = r.referred_id AND o.status = 'delivered'
            AND COALESCE(o.source, '') NOT IN ('reward', 'loyalty', 'referral')
            AND COALESCE(o.checkout_ref, '') NOT LIKE 'RFR%'
        )
        OR EXISTS (SELECT 1 FROM ebook_orders e WHERE e.clerk_user_id = r.referred_id AND e.status = 'paid')
      )
    RETURNING r.referrer_id`;
  return [...new Set(rows.map((x) => x.referrer_id))];
}

// ---- the reward: created once per GOAL points, and never twice ----
async function rewardIfDue(referrerId) {
  for (let i = 0; i < 5; i++) {
    let rows;
    try {
      rows = await sql`
        WITH s AS (
          SELECT
            COALESCE((SELECT SUM(points) FROM referrals WHERE referrer_id = ${referrerId} AND status = 'completed'), 0) AS earned,
            COALESCE((SELECT SUM(points_spent) FROM referral_rewards WHERE referrer_id = ${referrerId}), 0) AS spent,
            (SELECT COUNT(*)::int FROM referral_rewards WHERE referrer_id = ${referrerId}) AS n
        )
        INSERT INTO referral_rewards (referrer_id, cycle, gb, points_spent)
        SELECT ${referrerId}, s.n + 1, ${REWARD_GB}, ${GOAL} FROM s WHERE s.earned - s.spent >= ${GOAL}
        RETURNING id`;
    } catch (error) {
      if (error.code === "23505") continue; // another request created it first: count again
      throw error;
    }
    if (!rows.length) return; // nothing more is due
  }
}

// Sends the free data. The number is the profile number when it is an MTN number, otherwise the person is asked for one.
async function settleReward(r, placeLine, phoneOverride = null) {
  const [u] =
    await sql`SELECT phone FROM public.ecodata_users WHERE clerk_user_id = ${r.referrer_id} LIMIT 1`;
  const phone = phoneOverride || u?.phone || "";
  if (!isMtn(phone)) {
    await sql`UPDATE referral_rewards SET status = 'needs_number', updated_at = NOW() WHERE id = ${r.id}::uuid AND status IN ('pending', 'needs_number')`;
    return "needs_number";
  }

  // Claim it, so only one caller can place it
  const [claimed] =
    await sql`UPDATE referral_rewards SET status = 'placing', phone = ${phone}, updated_at = NOW()
                              WHERE id = ${r.id}::uuid AND status IN ('pending', 'needs_number') RETURNING id`;
  if (!claimed) return "busy";

  const reference = `RFR${String(r.id).replace(/-/g, "").slice(0, 10).toUpperCase()}`;
  try {
    // ADAPT: the same function the loyalty and monthly rewards use to send free data on Normal delivery.
    // If yours takes different arguments, change only this call.
    const out = await placeLine({
      userId: r.referrer_id,
      phone,
      gb: r.gb,
      reference,
    });
    if (out && (out.ok === false || out.status === "failed"))
      throw new Error(out.message || "the bundle was refused");
    await sql`UPDATE referral_rewards SET status = 'placed', reference = ${reference}, updated_at = NOW() WHERE id = ${r.id}::uuid`;
    return "placed";
  } catch (error) {
    console.error(
      "[referrals] could not place the reward:",
      r.id,
      error.message,
    );
    await sql`UPDATE referral_rewards SET status = 'review', reference = ${reference}, updated_at = NOW() WHERE id = ${r.id}::uuid`;
    return "review";
  }
}

async function tick(placeLine) {
  for (const id of await completeEligible()) await rewardIfDue(id);
  const due =
    await sql`SELECT id, referrer_id, gb FROM referral_rewards WHERE status = 'pending' ORDER BY created_at LIMIT 20`;
  for (const r of due) await settleReward(r, placeLine);
  await sql`UPDATE referral_rewards SET status = 'review', updated_at = NOW() WHERE status = 'placing' AND updated_at < NOW() - INTERVAL '15 minutes'`;
}

// Runs every 10 minutes while the app is in use, and for 2 hours after an order (see scheduler.js)
export function startReferrals(placeLine) {
  every("referrals", () => tick(placeLine), 10 * 60_000);
}

export function registerReferralRoutes(app, { adminGuard, placeLine } = {}) {
  // Just the code: used by the share buttons
  app.get(
    "/api/mobile/referrals/code",
    route("code", async (req, res) => {
      const userId = signedIn(req, res);
      if (!userId) return;
      res.json({ success: true, code: await ensureCode(userId) });
    }),
  );

  // Links a new person to the friend who invited them. A clear "no" is still an answer (200), so the website forgets the code.
  app.post(
    "/api/mobile/referrals/attach",
    route("attach", async (req, res) => {
      const userId = signedIn(req, res);
      if (!userId) return;
      const no = (reason) =>
        res.json({ success: true, attached: false, reason });

      const code = text(req.body?.code, 12).toUpperCase();
      if (!CODE.test(code)) return no("invalid");

      const [me] =
        await sql`SELECT created_at, phone FROM public.ecodata_users WHERE clerk_user_id = ${userId} LIMIT 1`;
      if (!me) return bad(res, "Your account is still being set up.", 409); // the website tries again in a few seconds
      if (Date.now() - new Date(me.created_at).getTime() > 3 * DAY)
        return no("not_new");

      const [owner] =
        await sql`SELECT c.clerk_user_id, u.phone FROM referral_codes c
                              LEFT JOIN public.ecodata_users u ON u.clerk_user_id = c.clerk_user_id WHERE c.code = ${code} LIMIT 1`;
      if (!owner) return no("invalid");
      if (owner.clerk_user_id === userId) return no("self");
      if (me.phone && owner.phone && me.phone === owner.phone)
        return no("same_phone");

      const [already] =
        await sql`SELECT 1 AS x FROM referrals WHERE referred_id = ${userId} LIMIT 1`;
      if (already) return no("already");
      const [bought] =
        await sql`SELECT 1 AS x FROM orders WHERE clerk_user_id = ${userId}
                               UNION ALL SELECT 1 FROM ebook_orders WHERE clerk_user_id = ${userId} AND status = 'paid' LIMIT 1`;
      if (bought) return no("not_new");

      await sql`INSERT INTO referrals (referrer_id, referred_id) VALUES (${owner.clerk_user_id}, ${userId}) ON CONFLICT (referred_id) DO NOTHING`;
      res.json({ success: true, attached: true });
    }),
  );

  // My referral page: credits anything that was delivered since last time, then shows where I stand
  app.get(
    "/api/mobile/referrals",
    route("mine", async (req, res) => {
      const userId = signedIn(req, res);
      if (!userId) return;

      const code = await ensureCode(userId);
      await completeEligible(userId);
      await rewardIfDue(userId);
      if (placeLine) {
        const due =
          await sql`SELECT id, referrer_id, gb FROM referral_rewards WHERE referrer_id = ${userId} AND status = 'pending' ORDER BY created_at LIMIT 5`;
        for (const r of due) await settleReward(r, placeLine);
      }

      const [s] =
        await sql`SELECT COALESCE(SUM(points) FILTER (WHERE status = 'completed'), 0)::float AS earned,
                                 COUNT(*) FILTER (WHERE status = 'completed')::int AS completed,
                                 COUNT(*) FILTER (WHERE status = 'pending')::int AS pending
                          FROM referrals WHERE referrer_id = ${userId}`;
      const rewards =
        await sql`SELECT cycle, gb, status, points_spent, created_at FROM referral_rewards WHERE referrer_id = ${userId} ORDER BY cycle DESC LIMIT 20`;
      const list =
        await sql`SELECT r.status, r.points, r.created_at, u.full_name FROM referrals r
                           LEFT JOIN public.ecodata_users u ON u.clerk_user_id = r.referred_id
                           WHERE r.referrer_id = ${userId} ORDER BY r.created_at DESC LIMIT 100`;

      const spent = rewards.reduce((n, r) => n + Number(r.points_spent), 0);
      res.json({
        success: true,
        code,
        goal: GOAL,
        perReferral: POINTS,
        rewardGb: REWARD_GB,
        earned: s.earned,
        spent,
        balance: Math.max(s.earned - spent, 0),
        friends: {
          total: s.completed + s.pending,
          completed: s.completed,
          pending: s.pending,
        },
        rewards: rewards.map((r) => ({
          cycle: r.cycle,
          gb: r.gb,
          status: r.status,
          createdAt: ms(r.created_at),
        })),
        needsNumber: rewards.some((r) => r.status === "needs_number"),
        list: list.map((r) => ({
          name: shortName(r.full_name),
          status: r.status,
          points: Number(r.points),
          createdAt: ms(r.created_at),
        })),
      });
    }),
  );

  // A winner without an MTN number on the profile adds one
  app.post(
    "/api/mobile/referrals/claim",
    route("claim", async (req, res) => {
      const userId = signedIn(req, res);
      if (!userId) return;
      const phone = text(req.body?.phone, 10);
      if (!isMtn(phone)) return bad(res, "Enter a 10-digit MTN number.");
      const [r] =
        await sql`SELECT id, referrer_id, gb FROM referral_rewards WHERE referrer_id = ${userId} AND status = 'needs_number' ORDER BY created_at LIMIT 1`;
      if (!r) return bad(res, "There is no reward waiting for a number.", 404);
      const status = await settleReward(r, placeLine, phone);
      res.json({ success: status === "placed", status });
    }),
  );

  // ===== Admin only =====
  if (!adminGuard) return;

  app.get(
    "/api/internal/referrals/summary",
    adminGuard,
    route("summary", async (req, res) => {
      const referrals =
        await sql`SELECT status, COUNT(*)::int AS n FROM referrals GROUP BY status`;
      const rewards =
        await sql`SELECT status, COUNT(*)::int AS n FROM referral_rewards GROUP BY status`;
      res.json({ success: true, referrals, rewards });
    }),
  );

  // Rewards that need a person to look at them (status review), with who they belong to
  app.get(
    "/api/internal/referrals/rewards",
    adminGuard,
    route("rewards", async (req, res) => {
      const status = ["pending", "needs_number", "placed", "review"].includes(
        String(req.query.status),
      )
        ? String(req.query.status)
        : "review";
      const rows =
        await sql`SELECT w.id, w.cycle, w.gb, w.status, w.phone, w.reference, w.created_at, u.email, u.full_name
                           FROM referral_rewards w LEFT JOIN public.ecodata_users u ON u.clerk_user_id = w.referrer_id
                           WHERE w.status = ${status} ORDER BY w.created_at DESC LIMIT 100`;
      res.json({ success: true, rewards: rows });
    }),
  );

  // Runs the check now, without waiting for the timer
  app.post(
    "/api/internal/referrals/run",
    adminGuard,
    route("run", async (req, res) => {
      if (!placeLine) return bad(res, "placeLine is not connected.", 500);
      await tick(placeLine);
      res.json({ success: true });
    }),
  );
}
