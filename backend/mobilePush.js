import { getAuth } from "@clerk/express";
import sql from "./db.js";

const EXPO_PUSH = "https://exp.host/--/api/v2/push/send";
const TOKEN = /^Expo(?:nent)?PushToken\[[A-Za-z0-9_-]+\]$/;

const message = (to, n) => ({
  to,
  title: n.title,
  body: n.body,
  sound: "default",
  channelId: "default",
  priority: "high",
  data: { route: n.route || "/notifications", type: n.type || "system", id: n.id },
});

// Pushes each notice: { userId (empty = every user), id, type, title, body, route }
export async function sendPush(notices) {
  const list = (notices || []).filter((n) => n?.title && n?.body);
  if (!list.length) return;

  const messages = [];

  const targeted = list.filter((n) => n.userId);
  if (targeted.length) {
    const ids = [...new Set(targeted.map((n) => n.userId))];
    const devices = await sql`SELECT token, clerk_user_id FROM push_devices WHERE clerk_user_id = ANY(${ids})`;
    const byUser = new Map();
    for (const d of devices) byUser.set(d.clerk_user_id, [...(byUser.get(d.clerk_user_id) ?? []), d.token]);
    for (const n of targeted) for (const to of byUser.get(n.userId) ?? []) messages.push(message(to, n));
  }

  const everyone = list.filter((n) => !n.userId);
  if (everyone.length) {
    const devices = await sql`SELECT token FROM push_devices`;
    for (const n of everyone) for (const d of devices) messages.push(message(d.token, n));
  }

  // Expo takes up to 100 messages per request
  const dead = [];
  for (let i = 0; i < messages.length; i += 100) {
    const chunk = messages.slice(i, i + 100);
    const res = await fetch(EXPO_PUSH, {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
        ...(process.env.EXPO_ACCESS_TOKEN ? { Authorization: `Bearer ${process.env.EXPO_ACCESS_TOKEN}` } : {}),
      },
      body: JSON.stringify(chunk),
      signal: AbortSignal.timeout(15_000),
    }).catch(() => null);

    const json = res ? await res.json().catch(() => null) : null;
    if (!res?.ok || !Array.isArray(json?.data)) {
      console.error("[push] Expo did not accept a batch:", res?.status);
      continue;
    }
    json.data.forEach((t, k) => {
      if (t.status !== "error") return;
      if (t.details?.error === "DeviceNotRegistered") dead.push(chunk[k].to);
      else console.error("[push] not sent:", t.details?.error || t.message);
    });
  }

  // Phones that uninstalled the app are forgotten
  if (dead.length) await sql`DELETE FROM push_devices WHERE token = ANY(${dead})`;
}

export function registerMobilePushRoutes(app) {
  // The phone tells us its push address. A phone always belongs to whoever signed in last.
  app.post("/api/mobile/devices", async (req, res) => {
    try {
      const { userId } = getAuth(req);
      if (!userId) return res.status(401).json({ success: false, message: "Please sign in to continue." });

      const token = String(req.body?.token || "").trim();
      if (!TOKEN.test(token)) return res.status(400).json({ success: false, message: "That is not a push token." });
      const platform = String(req.body?.platform || "").slice(0, 20);

      await sql`
        INSERT INTO push_devices (token, clerk_user_id, platform)
        VALUES (${token}, ${userId}, ${platform})
        ON CONFLICT (token) DO UPDATE
          SET clerk_user_id = EXCLUDED.clerk_user_id, platform = EXCLUDED.platform, updated_at = NOW()`;
      return res.json({ success: true });
    } catch (error) {
      console.error("[EcoData mobile devices]", error.message);
      return res.status(500).json({ success: false, message: "Could not save this phone." });
    }
  });

  // Called on sign-out, so the next person on this phone does not get your alerts
  app.post("/api/mobile/devices/remove", async (req, res) => {
    try {
      const { userId } = getAuth(req);
      if (!userId) return res.status(401).json({ success: false, message: "Please sign in to continue." });

      await sql`DELETE FROM push_devices WHERE token = ${String(req.body?.token || "")} AND clerk_user_id = ${userId}`;
      return res.json({ success: true });
    } catch (error) {
      return res.status(500).json({ success: false, message: "Could not remove this phone." });
    }
  });
}