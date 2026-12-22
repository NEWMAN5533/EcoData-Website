// Asks DataMart whether an MTN number may receive a bundle, through the server's own /api/verify-recipient route.
const SELF = `http://127.0.0.1:${process.env.PORT || 3000}`;
const BLOCK_CODES = new Set([
  "INVALID_RECIPIENT",
  "RECIPIENT_NOT_VERIFIED",
  "RECIPIENT_ACTIVATION_REQUIRED",
]);

export async function rawDataMartVerify(phone, opts = {}) {
  const network = String(opts.network || "mtn");
  const size = Number(opts.size) || 1;
  try {
    const res = await fetch(`${SELF}/api/verify-recipient`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({
        network,
        phoneNumber: phone, recipient: phone, recipientNumber: phone, phone,
        size, bundleSize: size, capacity: size, volume: size,
      }),
      signal: AbortSignal.timeout(10_000),
    });
    return { status: res.status, json: await res.json().catch(() => null) };
  } catch (error) {
    return { status: 0, json: null, error: error.message };
  }
}

// Only a clear "not verified" answer blocks. A busy vendor, a timeout or an answer we do not recognise never does.
export function interpret(status, json) {
  const code = String(
    json?.code ??
      json?.errorCode ??
      json?.data?.code ??
      json?.error?.code ??
      "",
  ).toUpperCase();
  const proceed = json?.canProceed ?? json?.data?.canProceed;
  const activation = json?.activationRequired ?? json?.data?.activationRequired;

  if (proceed === true) return { verdict: "ok" };

  if (activation === true || BLOCK_CODES.has(code)) {
    return {
      verdict: "blocked",
      reason:
        code === "INVALID_RECIPIENT"
          ? "This number is not valid on MTN."
          : "This number is not verified yet.",
    };
  }

  console.warn(
    `[datamart-recipient] not understood: HTTP ${status}, code "${code}", fields: ${Object.keys(json ?? {}).join(", ") || "none"}`,
  );
  return {
    verdict: "unknown",
    reason: "Could not check this number right now.",
  };
}

export async function verifyDataMartRecipient(phone) {
  const raw = await rawDataMartVerify(phone);
  return interpret(raw.status, raw.json);
}
