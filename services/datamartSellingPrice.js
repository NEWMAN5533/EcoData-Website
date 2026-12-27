// src/services/dataMartSellingPrices.js

const MINIMUM_PROFIT = 0.20;

// Enter your chosen fixed selling prices here.
// These prices exclude the Paystack fee.
export const DATAMART_SELLING_PRICES = {
  mtn: {
    // Example format:
  
    1: 5.11,
    2: 10.11,
    3: 15.70,
    4: 19.89,
    5: 23.90,
    6: 27.40,
    8: 36.30,
    10: 44.40,
    15: 62.70,
    20: 82.50,
    25: 102.80,
    30: 124.50,
    40: 161.70,
    50: 204.40
  },

  telecel: {
    // Example format:

    10: 42.60,
    15: 63.70,
    20: 86.80,
    25: 107.50,
    30: 128.65,
    35: 145.50,
    45: 188.40,
    50: 202.70,
    100: 404.50
  },

  at: {
    // Example format:
    // 1: 7.50,
    1: 5.11,
    2: 10.11,
    3: 14.40,
    4: 19.40,
    5: 23.70,
    6: 26.80,
    8: 36.40,
    10: 44.40,
    12: 51.80,
    15: 64.40,
    25: 107.60,
    30: 131.40,
    40: 168.50,
    50: 200.40,
  },
};

export function getDataMartSellingPrice(network, volume) {
  const normalizedNetwork = String(network || "")
    .trim()
    .toLowerCase()
    .replace("airteltigo", "at")
    .replace("airtel-tigo", "at");

  const size = Number(volume);
  const price = DATAMART_SELLING_PRICES[normalizedNetwork]?.[size];

  if (!Number.isFinite(price) || price <= 0) {
    throw new Error(
      `No DataMart selling price configured for ${normalizedNetwork} ${size}GB.`
    );
  }

  return price;
}

export function checkDataMartProfit({
  network,
  volume,
  providerCost,
}) {
  const sellingPrice = getDataMartSellingPrice(network, volume);
  const cost = Number(providerCost);

  if (!Number.isFinite(cost) || cost < 0) {
    throw new Error("Invalid DataMart provider cost.");
  }

  const grossProfit = Number((sellingPrice - cost).toFixed(2));

  return {
    sellingPrice,
    providerCost: cost,
    grossProfit,
    minimumProfit: MINIMUM_PROFIT,
    profitable: grossProfit >= MINIMUM_PROFIT,
  };
}








//==============================
// AGENTS MARGING
//==============================
export function calculateAgentEarnings({
  basePrice,
  agentSellingPrice,
}) {
  const base = Number(basePrice);
  const selling = Number(agentSellingPrice);

  if (
    !Number.isFinite(base) ||
    !Number.isFinite(selling) ||
    base <= 0 ||
    selling < base
  ) {
    throw new Error("Invalid agent pricing.");
  }

  return {
    basePrice: Number(base.toFixed(2)),
    sellingPrice: Number(selling.toFixed(2)),
    grossEarnings: Number((selling - base).toFixed(2)),
  };
}
