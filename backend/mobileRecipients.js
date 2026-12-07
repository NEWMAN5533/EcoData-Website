import { getAuth } from "@clerk/express";
import sql from "./db.js";
import { routeFor, swiftOfferFor } from "./deliveryRouting.js";
import { SWIFT_BASE, swiftConfigured, swiftHeaders } from "./swiftdata.js";

const NAME = { mtn: "MTN", telecel: "Telecel", airteltigo: "AirtelTigo" };
const PREFIXES = {
  mtn: ["024", "025", "053", "054", "055", "059"],
  telecel: ["020", "050"],
  airteltigo: ["026", "027", "056", "057"],
};
const CACHE_HOURS = 6; // a number that passed is not asked again for this long
const CHUNK = 500; // SwiftData accepts up to 2000

const last9 = (p) =>
  String(p ?? "")
    .replace(/\D/g, "")
    .slice(-9);

// Returns a Map: phone -> { status: "ok" | "blocked" | "invalid" | "unknown" | "unchecked", reason? }
export async function checkNumbers({ phones, network, delivery }) {
  const out = new Map();
  const unique = [...new Set(phones.map((p) => String(p).trim()))];
  const all = (status, reason) =>
    unique.forEach((p) => out.set(p, { status, reason }));

  let route;
  try {
    route = routeFor({ package: delivery, network });
  } catch {
    all("unchecked", "Unknown network or delivery option.");
    return out;
  }

  // This check belongs to SwiftData. DataMart (Normal) lines have their own check.
  if (route.vendor !== "swiftdata") {
    all("unchecked");
    return out;
  }

  const offerSlug = swiftOfferFor(route);
  if (!offerSlug || !swiftConfigured()) {
    all("unknown", "Could not check this number right now.");
    return out;
  }

  // 1. What we can tell without asking anyone
  const toCheck = [];
  for (const p of unique) {
    if (!/^0\d{9}$/.test(p))
      out.set(p, { status: "invalid", reason: "Not a valid 10-digit number." });
    else if (!PREFIXES[route.network].includes(p.slice(0, 3))) {
      out.set(p, {
        status: "blocked",
        reason: `Not an ${NAME[route.network]} number.`,
      });
    } else toCheck.push(p);
  }

  // 2. Numbers that passed recently
  let pending = toCheck;
  if (toCheck.length) {
    const fresh = await sql`
      SELECT phone FROM recipient_checks
      WHERE offer = ${offerSlug} AND phone = ANY(${toCheck})
        AND checked_at > NOW() - make_interval(hours => ${CACHE_HOURS})`;
    const passed = new Set(fresh.map((r) => r.phone));
    passed.forEach((p) => out.set(p, { status: "ok" }));
    pending = toCheck.filter((p) => !passed.has(p));
  }

  // 3. The rest go to SwiftData, in batches
  for (let i = 0; i < pending.length; i += CHUNK) {
    const chunk = pending.slice(i, i + CHUNK);

    const res = await fetch(`${SWIFT_BASE}/v2/beneficiary-check`, {
      method: "POST",
      headers: swiftHeaders(),
      body: JSON.stringify({ phones: chunk, offerSlug }),
      signal: AbortSignal.timeout(20_000),
    }).catch(() => null);
    const json = res ? await res.json().catch(() => null) : null;

    if (!res?.ok || !json?.success) {
      if (res && (res.status === 401 || res.status === 403)) {
        console.error(
          "[recipients] SwiftData refused the key (needs the orders permission):",
          res.status,
          json?.error?.message ?? "",
        );
      } else {
        console.warn(
          "[recipients] SwiftData check failed:",
          res?.status ?? "no answer",
        );
      }
      chunk.forEach((p) =>
        out.set(p, {
          status: "unknown",
          reason: "Could not check this number right now.",
        }),
      );
      continue;
    }

    const d = json.data ?? {};
    const rows = Array.isArray(d.results)
      ? d.results
      : Array.isArray(d.items)
        ? d.items
        : Array.isArray(d)
          ? d
          : [];
    if (!rows.length)
      console.warn(
        "[recipients] could not read SwiftData's answer. Fields:",
        Object.keys(d).join(", "),
      );

    const byPhone = new Map(
      rows.map((r) => [
        last9(r.msisdn ?? r.phone ?? r.phoneNumber ?? r.number),
        r,
      ]),
    );
    const good = [];

    for (const p of chunk) {
      const r = byPhone.get(last9(p));
      if (!r || typeof r.eligible !== "boolean") {
        out.set(p, {
          status: "unknown",
          reason: "No clear answer for this number.",
        }); // never blocked on a guess
      } else if (r.eligible) {
        out.set(p, { status: "ok" });
        good.push(p);
      } else {
        out.set(p, {
          status: "blocked",
          reason: String(
            r.reason ??
              r.message ??
              r.error ??
              "This number cannot receive this bundle.",
          ),
        });
      }
    }

    if (good.length) {
      await sql`
        INSERT INTO recipient_checks (phone, offer, checked_at)
        SELECT p, ${offerSlug}, NOW() FROM unnest(${good}::text[]) AS p
        ON CONFLICT (phone, offer) DO UPDATE SET checked_at = NOW()`.catch(
        () => {},
      );
    }
  }

  return out;
}

const lastCall = new Map();

export function registerMobileRecipientRoutes(app) {
  // The bulk workspace asks this before lines are added to the cart
  app.post("/api/mobile/recipients/check", async (req, res) => {
    try {
      const { userId } = getAuth(req);
      if (!userId)
        return res
          .status(401)
          .json({ success: false, message: "Please sign in to continue." });

      if (Date.now() - (lastCall.get(userId) || 0) < 1000) {
        return res
          .status(429)
          .json({ success: false, message: "Please wait a moment." });
      }
      if (lastCall.size > 5000) lastCall.clear();
      lastCall.set(userId, Date.now());

      const phones = Array.isArray(req.body?.phones)
        ? req.body.phones.filter((p) => typeof p === "string")
        : [];
      if (phones.length === 0 || phones.length > 500) {
        return res
          .status(400)
          .json({ success: false, message: "Send between 1 and 500 numbers." });
      }

      const results = await checkNumbers({
        phones,
        network: String(req.body?.network || ""),
        delivery: String(req.body?.delivery || ""),
      });

      return res.json({
        success: true,
        results: [...results].map(([phone, v]) => ({ phone, ...v })),
      });
    } catch (error) {
      console.error("[EcoData mobile recipients]", error.message);
      return res
        .status(500)
        .json({
          success: false,
          message: "Unable to check the numbers right now.",
        });
    }
  });
}
