// Football scores from football-data.org (free plan). Everyone shares the same cached answers.
const BASE = "https://api.football-data.org/v4";
const DAY = 86_400_000;

// ---- calling football-data.org politely: the free plan allows 10 requests a minute ----
const recent = [];
async function upstream(path) {
  const key = process.env.FOOTBALL_DATA_API_KEY;
  if (!key)
    throw Object.assign(new Error("FOOTBALL_DATA_API_KEY is not set"), {
      code: "NOT_CONFIGURED",
    });

  const now = Date.now();
  while (recent.length && now - recent[0] > 60_000) recent.shift();
  if (recent.length >= 8)
    throw Object.assign(new Error("Too many requests to football-data.org"), {
      code: "BUSY",
    });
  recent.push(now);

  const res = await fetch(`${BASE}${path}`, {
    headers: { "X-Auth-Token": key },
    signal: AbortSignal.timeout(10_000),
  });
  if (res.status === 429)
    throw Object.assign(
      new Error("football-data.org says: too many requests"),
      { code: "BUSY" },
    );
  if (!res.ok) throw new Error(`football-data.org answered ${res.status}`);
  return res.json();
}

// ---- a shared cache: callers within the time share one answer, and a failure shows the last good answer ----
const store = new Map();
async function cached(key, ttlFor, load) {
  const hit = store.get(key);
  if (hit && !hit.pending && Date.now() < hit.expires) return hit.value;
  if (hit?.pending) return hit.pending;

  const pending = load().then(
    (value) => {
      store.set(key, { value, expires: Date.now() + ttlFor(value) });
      return value;
    },
    (error) => {
      if (hit?.value) {
        store.set(key, { value: hit.value, expires: Date.now() + 20_000 }); // try again soon
        return { ...hit.value, stale: true };
      }
      store.delete(key);
      throw error;
    },
  );
  store.set(key, { value: hit?.value, expires: 0, pending });
  return pending;
}

// ---- turning football-data.org's answers into one simple shape ----
const LIVE = new Set(["IN_PLAY", "PAUSED", "LIVE"]);
const cap = (s) =>
  String(s).charAt(0).toUpperCase() + String(s).slice(1).toLowerCase();
const statusOf = (s) =>
  LIVE.has(s)
    ? "live"
    : s === "FINISHED" || s === "AWARDED"
      ? "finished"
      : ["POSTPONED", "SUSPENDED", "CANCELLED"].includes(s)
        ? "postponed"
        : "upcoming";

function minuteOf(m, status) {
  if (m.status === "PAUSED")
    return { minute: 45, label: "Half time", approx: false };
  if (status !== "live") return { minute: null, label: "", approx: false };
  const given = Number(m.minute);
  if (Number.isFinite(given) && given > 0) {
    const extra = Number(m.injuryTime);
    return {
      minute: given,
      label: extra > 0 ? `${given}+${extra}'` : `${given}'`,
      approx: false,
    };
  }
  // The data did not say: estimate it from the kick-off time, with a 15 minute break after the first half
  const elapsed = Math.floor(
    (Date.now() - new Date(m.utcDate).getTime()) / 60_000,
  );
  const est = Math.min(Math.max(elapsed > 47 ? elapsed - 15 : elapsed, 1), 120);
  return { minute: est, label: `~${est}'`, approx: true };
}

const team = (t = {}) => ({
  id: t.id ?? 0,
  name: t.shortName || t.name || "TBD",
  full: t.name || "TBD",
  tla:
    t.tla ||
    String(t.name || "?")
      .slice(0, 3)
      .toUpperCase(),
  crest: t.crest || "",
});

function toMatch(m) {
  const status = statusOf(m.status);
  const ft = m.score?.fullTime ?? {};
  const ht = m.score?.halfTime ?? {};
  const { minute, label, approx } = minuteOf(m, status);
  return {
    id: m.id,
    kickoff: m.utcDate,
    status,
    label:
      label ||
      (status === "finished"
        ? "FT"
        : status === "postponed"
          ? cap(m.status)
          : ""),
    minute,
    approx,
    competition: {
      id: m.competition?.id ?? 0,
      code: m.competition?.code ?? "",
      name: m.competition?.name ?? "",
      emblem: m.competition?.emblem ?? "",
    },
    home: team(m.homeTeam),
    away: team(m.awayTeam),
    score:
      status === "upcoming" || status === "postponed"
        ? null
        : { home: ft.home ?? 0, away: ft.away ?? 0 },
    halfTime: ht.home == null ? null : { home: ht.home, away: ht.away ?? 0 },
    matchday: m.matchday ?? null,
    stage: m.stage ?? null,
  };
}

function toEvents(m) {
  const homeId = m.homeTeam?.id;
  const side = (id) => (id === homeId ? "home" : "away");
  const goals = (m.goals ?? []).map((g) => ({
    minute: g.minute ?? null,
    extra: g.injuryTime ?? null,
    type: "goal",
    team: side(g.team?.id),
    player: g.scorer?.name ?? "",
    detail:
      g.type === "OWN" ? "Own goal" : g.type === "PENALTY" ? "Penalty" : "",
  }));
  const cards = (m.bookings ?? []).map((b) => ({
    minute: b.minute ?? null,
    extra: null,
    type: b.card === "YELLOW" ? "yellow" : "red",
    team: side(b.team?.id),
    player: b.player?.name ?? "",
    detail: "",
  }));
  return [...goals, ...cards].sort((a, b) => (a.minute ?? 0) - (b.minute ?? 0));
}

function toH2H(agg, list) {
  if (!agg || !agg.numberOfMatches) return null;
  return {
    total: agg.numberOfMatches,
    goals: agg.totalGoals ?? null,
    homeWins: agg.homeTeam?.wins ?? 0,
    draws: agg.homeTeam?.draws ?? 0,
    awayWins: agg.awayTeam?.wins ?? 0,
    matches: list.slice(0, 5).map((x) => ({
      id: x.id,
      date: x.utcDate,
      home: team(x.homeTeam).name,
      away: team(x.awayTeam).name,
      homeScore: x.score?.fullTime?.home ?? null,
      awayScore: x.score?.fullTime?.away ?? null,
    })),
  };
}

// The league table, kept for 6 hours. It gives each team's position, points, goals and form.
const standings = (code) =>
  cached(
    `table:${code}`,
    () => 6 * 3_600_000,
    async () => {
      const d = await upstream(`/competitions/${code}/standings`);
      const rows = (d.standings ?? [])
        .filter((s) => s.type === "TOTAL")
        .flatMap((s) => s.table ?? []);
      return rows.map((r) => ({
        teamId: r.team?.id,
        position: r.position,
        played: r.playedGames ?? 0,
        won: r.won ?? 0,
        draw: r.draw ?? 0,
        lost: r.lost ?? 0,
        points: r.points ?? 0,
        goalsFor: r.goalsFor ?? 0,
        goalsAgainst: r.goalsAgainst ?? 0,
        goalDiff: r.goalDifference ?? 0,
        form:
          typeof r.form === "string"
            ? r.form.split(",").filter(Boolean).slice(-5)
            : [],
      }));
    },
  );

async function loadDetail(id) {
  const d = await upstream(`/matches/${id}`);
  const raw = d.match ?? d;
  const match = toMatch(raw);

  // The table and the last meetings are extras: a failure here never breaks the page
  const [table, last] = await Promise.all([
    raw.competition?.code
      ? standings(raw.competition.code).catch(() => null)
      : null,
    upstream(`/matches/${id}/head2head?limit=5`).catch(() => null),
  ]);

  return {
    match,
    table: table
      ? {
          home: table.find((r) => r.teamId === match.home.id) ?? null,
          away: table.find((r) => r.teamId === match.away.id) ?? null,
        }
      : null,
    h2h: toH2H(last?.aggregates ?? d.head2head ?? null, last?.matches ?? []),
    events: toEvents(raw),
    stats: [], // possession, shots and so on: not in the free plan. The page shows them when a provider fills this list.
    updatedAt: Date.now(),
  };
}

const listTtl = ({ matches }) => {
  const now = Date.now();
  if (matches.some((m) => m.status === "live")) return 45_000;
  if (
    matches.some(
      (m) =>
        m.status === "upcoming" &&
        new Date(m.kickoff).getTime() - now < 2 * 3_600_000,
    )
  )
    return 2 * 60_000;
  return 10 * 60_000;
};

const ymd = (d) => d.toISOString().slice(0, 10);
const validDate = (s) =>
  /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(`${s}T00:00:00Z`));

const fail = (res, error) => {
  console.error("[football] failed:", error.message);
  return res
    .status(error.code === "BUSY" ? 503 : 502)
    .json({
      success: false,
      message:
        "Live scores are not available right now. Please try again in a minute.",
    });
};

export function registerFootballRoutes(app, { adminGuard } = {}) {
  // Public: everyone can see the scores, signed in or not
  app.get("/api/mobile/football/matches", async (req, res) => {
    try {
      let from = String(req.query.from || "");
      let to = String(req.query.to || "");
      if (
        !validDate(from) ||
        !validDate(to) ||
        Date.parse(to) < Date.parse(from) ||
        (Date.parse(to) - Date.parse(from)) / DAY > 7
      ) {
        from = ymd(new Date(Date.now() - DAY)); // yesterday's results, today, and the next two days
        to = ymd(new Date(Date.now() + 2 * DAY));
      }
      const data = await cached(`list:${from}:${to}`, listTtl, async () => {
        const d = await upstream(`/matches?dateFrom=${from}&dateTo=${to}`);
        const matches = (d.matches ?? [])
          .map(toMatch)
          .sort((a, b) => new Date(a.kickoff) - new Date(b.kickoff));
        return { matches, updatedAt: Date.now() };
      });
      res.set("Cache-Control", "public, max-age=20");
      return res.json({ success: true, configured: true, ...data });
    } catch (error) {
      if (error.code === "NOT_CONFIGURED") {
        console.warn(
          "[football] FOOTBALL_DATA_API_KEY is not set, so the scores page is empty.",
        );
        return res.json({
          success: true,
          configured: false,
          matches: [],
          updatedAt: Date.now(),
        });
      }
      return fail(res, error);
    }
  });

  app.get("/api/mobile/football/matches/:id", async (req, res) => {
    const id = String(req.params.id || "");
    if (!/^\d{1,10}$/.test(id))
      return res
        .status(400)
        .json({ success: false, message: "Unknown match." });
    try {
      const data = await cached(
        `match:${id}`,
        (d) => (d.match.status === "live" ? 30_000 : 10 * 60_000),
        () => loadDetail(id),
      );
      res.set("Cache-Control", "public, max-age=20");
      return res.json({ success: true, ...data });
    } catch (error) {
      if (error.code === "NOT_CONFIGURED")
        return res
          .status(503)
          .json({ success: false, message: "Live scores are being set up." });
      return fail(res, error);
    }
  });

  // Admin only: the raw answer from football-data.org, to check what a field really looks like
  if (adminGuard) {
    app.get("/api/internal/football/raw", adminGuard, async (req, res) => {
      const path = String(req.query.path || "/matches");
      if (
        !/^\/(matches(\/\d+)?(\/head2head)?|competitions\/[A-Z0-9]+\/standings)(\?[\w=&.-]*)?$/.test(
          path,
        )
      ) {
        return res
          .status(400)
          .json({
            success: false,
            message:
              "Use /matches, /matches/ID, /matches/ID/head2head or /competitions/CODE/standings.",
          });
      }
      try {
        return res.json({ success: true, data: await upstream(path) });
      } catch (error) {
        return res.status(502).json({ success: false, message: error.message });
      }
    });
  }
}
