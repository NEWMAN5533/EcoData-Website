import { getAuth } from "@clerk/express";
import sql from "./db.js";
import {
  interpret,
  rawDataMartVerify,
  verifyDataMartRecipient,
} from "./datamartRecipient.js";
import { routeFor, swiftOfferFor } from "./deliveryRouting.js";
import { getFlag } from "./settings.js";
import { SWIFT_BASE, swiftConfigured, swiftHeaders } from "./swiftdata.js";

const NAME = { mtn: "MTN", telecel: "Telecel", airteltigo: "AirtelTigo" };
const PREFIXES = {
  mtn: ["024", "025", "053", "054", "055", "059"],
  telecel: ["020", "050"],
  airteltigo: ["026", "027", "056", "057"],
};
const CACHE_HOURS = 6;
const SWIFT_CHUNK = 500;
const DM_MAX = 50; // DataMart is asked one number at a time, so one request checks at most this many

const last9 = (p) =>
  String(p ?? "")
    .replace(/\D/g, "")
    .slice(-9);

async function mapLimit(items, limit, fn) {
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) await fn(items[next++]);
    }),
  );
}

// What can be said without asking anyone: a bad length, or a number on another network
function localChecks(unique, network, out) {
  const toCheck = [];
  for (const p of unique) {
    if (!/^0\d{9}$/.test(p))
      out.set(p, { status: "invalid", reason: "Not a valid 10-digit number." });
    else if (!PREFIXES[network].includes(p.slice(0, 3)))
      out.set(p, {
        status: "blocked",
        reason: `Not an ${NAME[network]} number.`,
      });
    else toCheck.push(p);
  }
  return toCheck;
}

async function passedRecently(phones, offer) {
  if (!phones.length) return new Set();
  const rows = await sql`
    SELECT phone FROM recipient_checks
    WHERE offer = ${offer} AND phone = ANY(${phones}) AND checked_at > NOW() - make_interval(hours => ${CACHE_HOURS})`;
  return new Set(rows.map((r) => r.phone));
}

const remember = (phones, offer) =>
  phones.length
    ? sql`INSERT INTO recipient_checks (phone, offer, checked_at)
          SELECT p, ${offer}, NOW() FROM unnest(${phones}::text[]) AS p
          ON CONFLICT (phone, offer) DO UPDATE SET checked_at = NOW()`.catch(
        () => {},
      )
    : Promise.resolve();

// ---- Normal delivery: DataMart, MTN numbers only ----
async function checkDataMart(unique, route, out) {
  if (route.network !== "mtn") {
    unique.forEach((p) => out.set(p, { status: "unchecked" })); // Telecel and AirtelTigo have no such check
    return out;
  }

  const enforce = await getFlag("datamart_recipient_check", true);
  const toCheck = localChecks(unique, "mtn", out);

  const passed = await passedRecently(toCheck, "datamart");
  passed.forEach((p) => out.set(p, { status: "ok" }));
  const pending = toCheck.filter((p) => !passed.has(p));

  const batch = pending.slice(0, DM_MAX);
  pending
    .slice(DM_MAX)
    .forEach((p) =>
      out.set(p, {
        status: "unknown",
        reason: "Too many numbers to check at once. Check them again.",
      }),
    );

  const good = [];
  await mapLimit(batch, 5, async (p) => {
    const r = await verifyDataMartRecipient(p);
    if (r.verdict === "ok") {
      out.set(p, { status: "ok" });
      good.push(p);
    } else if (r.verdict === "blocked") {
      // Switch OFF in app_settings: the buyer is told, but the payment is not blocked
      out.set(
        p,
        enforce
          ? { status: "blocked", reason: r.reason }
          : {
              status: "unknown",
              reason: `${r.reason} You can still order, but it may not be delivered.`,
            },
      );
    } else {
      out.set(p, { status: "unknown", reason: r.reason });
    }
  });
  await remember(good, "datamart");
  return out;
}

// ---- Express and Verified: SwiftData ----
async function checkSwift(unique, route, out) {
  const offerSlug = swiftOfferFor(route);
  if (!offerSlug || !swiftConfigured()) {
    unique.forEach((p) =>
      out.set(p, {
        status: "unknown",
        reason: "Could not check this number right now.",
      }),
    );
    return out;
  }

  const toCheck = localChecks(unique, route.network, out);
  const passed = await passedRecently(toCheck, offerSlug);
  passed.forEach((p) => out.set(p, { status: "ok" }));
  const pending = toCheck.filter((p) => !passed.has(p));

  for (let i = 0; i < pending.length; i += SWIFT_CHUNK) {
    const chunk = pending.slice(i, i + SWIFT_CHUNK);
    const res = await fetch(`${SWIFT_BASE}/v2/beneficiary-check`, {
      method: "POST",
      headers: swiftHeaders(),
      body: JSON.stringify({
        offerSlug,
        msisdns: chunk.map((p) => `233${last9(p)}`),
      }),
      signal: AbortSignal.timeout(20_000),
    }).catch(() => null);

    const data = res && res.ok ? await res.json().catch(() => null) : null;
    const list = data?.data?.results ?? data?.results ?? data?.data ?? [];

    if (!Array.isArray(list)) {
      chunk.forEach((p) =>
        out.set(p, {
          status: "unknown",
          reason: "Could not check this number right now.",
        }),
      );
      continue;
    }

    const good = [];
    for (const p of chunk) {
      const hit = list.find(
        (x) => last9(x.msisdn ?? x.phone ?? x.number) === last9(p),
      );
      if (!hit)
        out.set(p, { status: "unknown", reason: "No answer for this number." });
      else if (hit.eligible === true) {
        out.set(p, { status: "ok" });
        good.push(p);
      } else
        out.set(p, {
          status: "blocked",
          reason: hit.reason ?? "This number cannot receive this bundle.",
        });
    }
    await remember(good, offerSlug);
  }
  return out;
}

export async function checkNumbers({ phones, network, delivery }) {
  const out = new Map();
  const unique = [...new Set(phones.map((p) => String(p).trim()))];

  let route;
  try {
    route = routeFor({ package: delivery, network });
  } catch {
    unique.forEach((p) => out.set(p, { status: "unchecked" }));
    return out;
  }
  return route.vendor === "datamart"
    ? checkDataMart(unique, route, out)
    : checkSwift(unique, route, out);
}

const lastCall = new Map();

export function registerMobileRecipientRoutes(app, { adminGuard } = {}) {
  app.post("/api/mobile/recipients/check", async (req, res) => {
    try {
      const { userId } = getAuth(req);
      if (!userId)
        return res
          .status(401)
          .json({ success: false, message: "Please sign in to continue." });

      const now = Date.now();
      if (now - (lastCall.get(userId) ?? 0) < 500)
        return res
          .status(429)
          .json({
            success: false,
            message: "Please wait a moment and try again.",
          });
      lastCall.set(userId, now);

      const phones = Array.isArray(req.body?.phones) ? req.body.phones : [];
      const network = String(req.body?.network || "").toLowerCase();
      const delivery = String(req.body?.delivery || "normal").toLowerCase();

      if (!phones.length || phones.length > 500)
        return res
          .status(400)
          .json({ success: false, message: "Send between 1 and 500 numbers." });
      if (!NAME[network])
        return res
          .status(400)
          .json({ success: false, message: "Unknown network." });

      const map = await checkNumbers({ phones, network, delivery });
      return res.json({
        success: true,
        results: [...map].map(([phone, v]) => ({ phone, ...v })),
      });
    } catch (error) {
      console.error("[recipients] check failed:", error.message);
      return res
        .status(500)
        .json({
          success: false,
          message: "Could not check the numbers right now.",
        });
    }
  });

  // Admin only: shows exactly what DataMart answers for one number, so the answer can be read
  if (adminGuard) {
    app.get("/api/internal/recipient-check", adminGuard, async (req, res) => {
      const phone = String(req.query.phone || "").trim();
      if (!/^0\d{9}$/.test(phone))
        return res
          .status(400)
          .json({ success: false, message: "Use a 10-digit number." });
     const raw = await rawDataMartVerify(phone, { network: req.query.network, size: req.query.size });
      return res.json({
        success: true,
        http: raw.status,
        body: raw.json,
        error: raw.error ?? null,
        interpreted: interpret(raw.status, raw.json),
        enforce: await getFlag("datamart_recipient_check", true),
      });
    });
  }
}
