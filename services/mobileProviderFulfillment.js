import {
  getDataMartSellingPrice,
  checkDataMartProfit,
} from "./datamartSellingPrice.js";

import {
  purchaseWithDataMart,
  getDataMartPackages,
  matchDataMartPackage,
  mapNetworkToDataMart,
} from "./dataMartService.js";

import { siteNetwork } from "../backend/deliveryRouting.js";

/**
 * Mobile-only provider fulfillment.
 *
 * The caller must authenticate the user, verify the combined
 * Paystack payment, and validate the checkout amount first.
 *
 * This module must never verify Paystack or add a checkout fee.
 */
export async function submitMobileDataMartOrder({
  network,
  packageName = null, // TELECEL or AT_PREMIUM for those networks, null for MTN
  recipient,
  size,
  paymentReference,
}) {
  const capacity = Number(
    String(size ?? "")
      .trim()
      .replace(/\s*gb\s*/i, ""),
  );

  const phoneNumber = String(recipient ?? "").trim();
  const reference = String(paymentReference ?? "").trim();

  // The app says "airteltigo", the website's DataMart helpers say "at"
  const net = siteNetwork(network);

  const invalidFields = [];

  if (!net) invalidFields.push("network");
  if (!phoneNumber) invalidFields.push("recipient");
  if (!reference) invalidFields.push("paymentReference");

  if (!Number.isFinite(capacity) || capacity <= 0) {
    invalidFields.push("size");
  }

  if (invalidFields.length > 0) {
    console.error(
      "[EcoData][DataMart][INVALID_ORDER_DETAILS]",
      JSON.stringify({
        timestamp: new Date().toISOString(),
        invalidFields,
        network: String(network ?? "") || null,
        sizeReceived: String(size ?? ""),
        capacityParsed: Number.isFinite(capacity) ? capacity : null,
        hasRecipient: Boolean(phoneNumber),
        hasPaymentReference: Boolean(reference),
      }),
    );

    throw new Error("Invalid mobile order details.");
  }

  const sellingPrice = Number(getDataMartSellingPrice(net, capacity));

  if (!Number.isFinite(sellingPrice) || sellingPrice <= 0) {
    throw new Error("Invalid DataMart selling price.");
  }

  const packages = await getDataMartPackages(net);

  const matchedPackage = matchDataMartPackage(
    {
      network: net,
      size: capacity,
      price: sellingPrice,
    },
    packages,
  );

  if (!matchedPackage) {
    throw new Error("This Data bundle is unavailable.");
  }

  const profitCheck = checkDataMartProfit({
    network: net,
    volume: capacity,
    providerCost: matchedPackage.providerPrice,
  });

  if (!profitCheck.profitable) {
    throw new Error("This bundle is not currently available.");
  }

  // What goes in the request: TELECEL or AT_PREMIUM, or the existing MTN mapping
  const datamartNetwork = packageName ?? mapNetworkToDataMart(net);

  console.log(
    "[EcoData][DataMart][REQUEST]",
    JSON.stringify({ reference, appNetwork: network, helperNetwork: net, datamartNetwork, capacity }),
  );

  // Stable key: retries must reuse this exact key.
  const providerOrder = await purchaseWithDataMart({
    phoneNumber,
    network: datamartNetwork,
    capacity,
    idempotencyKey: `ecodata-mobile-${reference}`,
  });

  return {
    provider: "datamart",
    providerOrderReference: providerOrder?.orderReference ?? null,
    transactionReference: providerOrder?.transactionReference ?? null,
    purchaseId: providerOrder?.purchaseId ?? null,
    network: providerOrder?.network ?? network,
    capacity: providerOrder?.capacity ?? capacity,
    sellingPrice: profitCheck.sellingPrice,
    providerPrice: providerOrder?.price ?? matchedPackage.providerPrice,
    orderStatus: providerOrder?.orderStatus ?? "unknown",
  };
}




// The same base URL and key that purchaseWithDataMart already uses.
// Open that function in dataMartService.js and copy how it builds the URL and the key.
const DM_BASE = process.env.DATAMART_BASE_URL; // the part before /bulk-purchase
const DM_KEY = process.env.DATAMART_API_KEY;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const DONE = ["completed", "success", "successful", "delivered"];
const BAD = ["failed", "rejected", "cancelled", "canceled", "invalid", "error"];

// One batch. The idempotency key makes a repeat safe, so a timeout or a server error is retried.
async function postBulk(orders, idempotencyKey) {
  let reason = "";
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const res = await fetch(`${DM_BASE}/bulk-purchase`, {
        method: "POST",
        headers: { "X-API-Key": DM_KEY, "Content-Type": "application/json", "X-Idempotency-Key": idempotencyKey },
        body: JSON.stringify({ orders }),
        signal: AbortSignal.timeout(45_000),
      });
      const json = await res.json().catch(() => null);
      const retry = res.status >= 500 || res.status === 408 || res.status === 429 || !json;
      if (!retry) return { httpStatus: res.status, json };
      reason = `HTTP ${res.status}`;
    } catch (e) {
      reason = e.message;
    }
    if (attempt < 3) await sleep(2000 * attempt);
  }
  return { uncertain: true, reason };
}

/**
 * Mobile-only bulk fulfillment for DataMart.
 * items: [{ lineNo, network, packageName, recipient, size }]
 * Returns a Map: lineNo -> { outcome: "queued" | "delivered" | "failed" | "review", reason, vendorReference }
 * Like the single order, it never verifies Paystack and never adds a checkout fee.
 */
export async function submitMobileDataMartBulk({ checkoutReference, items }) {
  const results = new Map();
  const prepared = [];
  const packagesByNetwork = new Map();

  // 1. The same checks as a single order. A line that fails here was never sent.
  for (const it of items) {
    try {
      const capacity = Number(String(it.size ?? "").trim().replace(/\s*gb\s*/i, ""));
      const phoneNumber = String(it.recipient ?? "").trim();
      const net = siteNetwork(it.network);
      if (!net || !phoneNumber || !Number.isFinite(capacity) || capacity <= 0) throw new Error("Invalid order details.");

      const sellingPrice = Number(getDataMartSellingPrice(net, capacity));
      if (!Number.isFinite(sellingPrice) || sellingPrice <= 0) throw new Error("Invalid DataMart selling price.");

      if (!packagesByNetwork.has(net)) packagesByNetwork.set(net, await getDataMartPackages(net));
      const matched = matchDataMartPackage({ network: net, size: capacity, price: sellingPrice }, packagesByNetwork.get(net));
      if (!matched) throw new Error("This DataMart bundle is unavailable.");

      const profit = checkDataMartProfit({ network: net, volume: capacity, providerCost: matched.providerPrice });
      if (!profit.profitable) throw new Error("This DataMart bundle is not currently available.");

      prepared.push({
        lineNo: it.lineNo,
        ref: `${checkoutReference}-${it.lineNo}`,
        phoneNumber,
        network: it.packageName ?? mapNetworkToDataMart(net), // TELECEL, AT_PREMIUM, or the existing MTN value
        capacity: String(capacity), // the docs send it as a string
      });
    } catch (e) {
      results.set(it.lineNo, { outcome: "failed", reason: e.message });
    }
  }

  // 2. Batches of at most 50
  for (let i = 0; i < prepared.length; i += 50) {
    const batch = prepared.slice(i, i + 50);
    const batchNo = i / 50 + 1;

    const answer = await postBulk(
      batch.map((o) => ({ phoneNumber: o.phoneNumber, network: o.network, capacity: o.capacity, ref: o.ref })),
      `ecodata-mobile-bulk-${checkoutReference}-${batchNo}`,
    );

    // No answer after the retries: we cannot know what DataMart did, so these are checked by hand
    if (answer.uncertain) {
      console.error("[EcoData][DataMart][BULK_UNCERTAIN]", JSON.stringify({ checkoutReference, batchNo, reason: answer.reason }));
      batch.forEach((o) => results.set(o.lineNo, { outcome: "review", reason: answer.reason }));
      continue;
    }

    const { httpStatus, json } = answer;
    const data = json?.data;
    const rows = Array.isArray(data?.results) ? data.results : [];

    // Orders DataMart refused to validate, by our ref or by their position in the batch
    const invalid = new Map();
    for (const e of Array.isArray(data?.validationErrors) ? data.validationErrors : []) {
      const target = e?.ref ? batch.find((o) => o.ref === String(e.ref)) : batch[Number(e?.index) - 1];
      if (target) invalid.set(target.lineNo, String(e?.error ?? e?.message ?? "Invalid order"));
    }

    console.log(
      "[EcoData][DataMart][BULK_RESULT]",
      JSON.stringify({ checkoutReference, batchNo, httpStatus, sent: batch.length, summary: data?.summary ?? null }),
    );

    // The whole batch was refused (wrong key, not enough balance...): nothing was processed
    if (httpStatus >= 400 && rows.length === 0) {
      const batchReason = String(json?.message ?? json?.error ?? `HTTP ${httpStatus}`);
      console.error("[EcoData][DataMart][BULK_REFUSED]", JSON.stringify({ checkoutReference, batchNo, httpStatus, batchReason }));
      batch.forEach((o) => results.set(o.lineNo, { outcome: "failed", reason: invalid.get(o.lineNo) ?? batchReason }));
      continue;
    }

    const byRef = new Map(rows.map((r) => [String(r.ref ?? r.orderReference ?? ""), r]));

    for (const o of batch) {
      const r = byRef.get(o.ref);

      if (!r) {
        results.set(
          o.lineNo,
          invalid.has(o.lineNo)
            ? { outcome: "failed", reason: invalid.get(o.lineNo) }
            : { outcome: "review", reason: "Missing from the DataMart answer" }, // in neither list: check by hand
        );
        continue;
      }

      const s = String(r.status ?? "").trim().toLowerCase();
      results.set(o.lineNo, {
        outcome: DONE.includes(s) ? "delivered" : BAD.includes(s) ? "failed" : "queued",
        reason: BAD.includes(s) ? String(r.message ?? r.error ?? s) : "",
        vendorReference: r.orderReference || r.transactionReference || r.purchaseId || null, // same order of preference as the single order
      });
    }
  }

  return results;
}