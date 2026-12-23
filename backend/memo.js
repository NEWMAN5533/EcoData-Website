const store = new Map();

// Callers within ttlMs share one answer. Only for data that is the same for everyone.
export function memo(key, ttlMs, load) {
  const hit = store.get(key);
  if (hit && Date.now() - hit.at < ttlMs) return hit.value;
  const value = load().catch((error) => {
    store.delete(key); // a failure is never kept
    throw error;
  });
  store.set(key, { at: Date.now(), value });
  return value;
}

export const forget = (key) => store.delete(key);
