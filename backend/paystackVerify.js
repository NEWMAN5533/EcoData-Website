export async function verifyWithPaystack(reference) {
  const key = process.env.PAYSTACK_SECRET_KEY; // the same key name as in mobileProducts.js
  if (!key) return { ok: false };
  const res = await fetch(`https://api.paystack.co/transaction/verify/${encodeURIComponent(reference)}`, {
    headers: { Authorization: `Bearer ${key}` },
    signal: AbortSignal.timeout(15_000),
  }).catch(() => null);
  const json = res ? await res.json().catch(() => null) : null;
  if (!res?.ok || !json?.status) return { ok: false };
  return { ok: true, paid: json.data.status === "success", pesewas: Number(json.data.amount), currency: json.data.currency };
}