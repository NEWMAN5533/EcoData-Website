// One place that decides whether background work may wake the database.
const MIN = 60_000;
let lastTouch = 0; // the last time a person used the app
let workUntil = Date.now() + 30 * MIN; // after a restart: one half hour of checking, then sleep

export const touch = () => {
  lastTouch = Date.now();
};
export const markWork = (hours = 2) => {
  workUntil = Math.max(workUntil, Date.now() + hours * 60 * MIN);
};

// A drop-in for setInterval(fn, ms), with a name first: every("name", fn, ms, options)
//   someone is using the app     -> runs every ms
//   nobody, but an order waits   -> runs every slowMs (default 10 minutes)
//   nobody and nothing waiting   -> does not run, so the database can sleep
export function every(
  name,
  fn,
  ms,
  { idleMinutes = 10, slowMs = 10 * MIN, when, always = false } = {},
) {
  let last = 0;
  const timer = setInterval(async () => {
    if (process.env.BACKGROUND_JOBS === "off") return; // the emergency switch
    if (when && !when()) return;

    const force = typeof always === "function" ? always() : always;
    if (!force) {
      const active = Date.now() - lastTouch < idleMinutes * MIN;
      if (!active) {
        if (Date.now() >= workUntil) return;
        if (Date.now() - last < slowMs) return;
      }
    }
    last = Date.now();
    try {
      await fn();
    } catch (error) {
      console.error(`[${name}]`, error.message);
    }
  }, ms);
  timer.unref?.();
  return timer;
}


