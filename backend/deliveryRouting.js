// Which vendor handles an order, and what the package is called in that vendor's request.
// The VENDOR depends only on the delivery option. The PACKAGE NAME depends on the network.

export const VENDOR_BY_DELIVERY = {
  normal: "datamart",
  express: "swiftdata",
  verified: "swiftdata",
};

const NETWORK = { mtn: "mtn", telecel: "telecel", airteltigo: "airteltigo", at: "airteltigo", airtel: "airteltigo" };

// Telecel and AirtelTigo use the same package name whichever delivery option was picked
const OTHER_NETWORK_PACKAGE = {
  datamart: { telecel: "TELECEL", airteltigo: "AT_PREMIUM" },
  swiftdata: { telecel: "telecel_expiry_bundle", airteltigo: "at" },
};

// line = { package: "normal" | "express" | "verified", network: "mtn" | "telecel" | "airteltigo" | "at" }
export function routeFor(line) {
  const delivery = String(line?.package || "").toLowerCase();
  const network = NETWORK[String(line?.network || "").toLowerCase()];

  const vendor = VENDOR_BY_DELIVERY[delivery];
  if (!vendor) throw new Error(`Unknown delivery option: ${line?.package}`);
  if (!network) throw new Error(`Unknown network: ${line?.network}`);

  // MTN keeps the package names it already has: null means "use what you already send for MTN"
  const packageName = network === "mtn" ? null : OTHER_NETWORK_PACKAGE[vendor][network];

  return { vendor, packageName, network, delivery };
}


// The network codes the website's DataMart helpers use: mtn, telecel, at.
// The app says "airteltigo", the helpers say "at". If your helpers use "airteltigo", return it as it is.
export const siteNetwork = (network) => {
  const n = NETWORK[String(network || "").toLowerCase()];
  return n === "airteltigo" ? "at" : n ?? null;
};


// SwiftData's offerSlug for a line. Telecel and AirtelTigo come from the table above, MTN by delivery option.
// Check the MTN names once against GET /v2/catalog (the offerSlug of each MTN offer).
export const SWIFT_MTN_OFFER = {
  express: "mtn_data_express_delivery",
  verified: "mtn_verified_numbers",
};

export const swiftOfferFor = (route) => route.packageName ?? SWIFT_MTN_OFFER[route.delivery] ?? null;

