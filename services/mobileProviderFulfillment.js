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
