import sql from "./db.js";

const cache = new Map();

// A true/false setting from app_settings. If there is no row yet, the fallback is used.
export async function getFlag(key, fallback = true) {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < 15_000) return hit.value;

  let value = fallback;
  try {
    const [row] = await sql`SELECT value FROM app_settings WHERE key = ${key} LIMIT 1`;
    if (row && typeof row.value === "boolean") value = row.value;
  } catch (error) {
    console.error("[settings] could not read", key, error.message);
  }
  cache.set(key, { value, at: Date.now() });
  return value;
}

export const clearFlagCache = () => cache.clear();