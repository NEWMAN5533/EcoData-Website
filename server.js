// src/server.js
import express from "express";
import cors from "cors";
import dotenv from "dotenv";
import axios from "axios";
import path, { normalize } from "path";
import { fileURLToPath } from "url";
import bodyParser from "body-parser";
import { neon } from "@neondatabase/serverless";
const sql = neon(process.env.DATABASE_URL);

// Routes
import storeRouter from "./routes/storesRoute.js";
import paystackWebhookRouter from "./routes/paystackWebhookRouter.js";

import { verifySellingPrice } from "./frontend/sellingPrice.js";
import subscriptionRouter from "./routes/subscriptionRouter.js";
import adminRoute from "./routes/adminOrderUpdate.js";
import syncOrderRoute from "./routes/syncOrderStatus.js";
import validateRecipientRoute from "./routes/validateRecipient.js";
import restrictionsRoute from "./routes/restrictions.js";
import {
  getSwiftDataCatalog,
  findSwiftDataPackage,
} from "./services/swiftDataCatalog.js";
import exclusiveAgentRoute from "./routes/exclusivePage.js";
import afaRegisterRouter from "./routes/afaRegisterRoute.js";
import afaStatusRouter from "./routes/afaStatusRouter.js";
import getVoucherRouter from "./routes/getVouchersRoute.js";
import postVoucherRouter from "./routes/postVoucherRouter.js";
// Status polling
import swiftDataOrderStatusPolling from "./routes/swiftDataOrderStatusRoute.js";

import { getDataMartMashupPackages } from "./services/dataMartService.js";

/* =========================================
   VENDOR MANAGEMENT
========================================= */
import vendorManagementRouter from "./routes/vendorManagementRoute.js";
import { handleDataMartBuyDataRequest } from "./services/dataMartBundler.js";

/* =========================================
   DATAMART SERVICE
========================================= */
import { getDataMartOrderStatus } from "./services/dataMartService.js";
import {
  getDataMartOrderByProviderReference,
  updateDataMartOrder,
} from "./services/dataMartOrderRepository.js";

import webhookRouter from "./routes/dataMartWebhookRoute.js";

/* =========================================
   DATAMART RECIPIENT VERIFICATION
========================================= */
import dataMartRecipientVerificationRoute from "./routes/dataMartRecipientVerificationRoute.js";
import vendorSettingsRouter from "./routes/vendorSettingsRoute.js";
import vendorStatusRouter from "./routes/vendorStatus.js";

//=============================
// ECODATA STORE ROUTES
//=============================

// AUTH.USER
import { requireAuth, initializeClerk } from "./middleware/clerkAuth.js";
import { getAuth } from "@clerk/express";

// AUTH.USER.PROFILE
import accountRouter from "./routes/accountRoute.js";
import profileRouter from "./routes/profileRoute.js";

// AUTH.SELLER (PROFILE & LOGICS)
import sellerProfileRouter from "./routes/sellerProfileRoute.js";
import sellerLogoRouter from "./routes/sellerLogoRoute.js";
import sellerProductsRouter from "./routes/sellerProducts.js";
import createProductRouter from "./routes/product.js";
import sellerSettingsRouter from "./routes/sellerSettingsRoute.js";

// AUTH.ADMIN
import { admin, db } from "./firebaseAdmin.js";
import { startOrderSyncJob } from "./cron/syncOrders.js";
import { requiredAdmin } from "./middleware/clerkAuth.js";
import adminTestRouter from "./routes/adminTestRoute.js";
import adminAccessDashboardRouter from "./routes/adminDashboardRoute.js";
import adminSellersRouter from "./routes/adminSellersMap.js";

//MOBILE APP IMPORTS
import mobileAdmin from "./routes/mobileAdminRoute.js";
import { registerAdminOrderRoutes } from "./backend/adminOrders.js";
import mobileRouter from "./routes/mobileMe.js";
import { getMobileSellingPrice } from "./services/mobileSellingPrices.js";
import { submitMobileDataMartOrder } from "./services/mobileProviderFulfillment.js";
import { createMobileOrderPolling } from "./services/mobileOrderPolling.js";
import { updateMobileNeonOrder } from "./services/updateMobileNeonOrders.js";
import mobileOrdersRouter from "./routes/mobileMe.js";
import { syncSoon, toTracked, turnarounds } from "./backend/mobileOrders.js";
import { registerMobileAirtimeRoutes } from "./backend/mobileAirtime.js";
import { registerMobileAfaRoutes } from "./backend/mobileAfa.js";
import { registerMobileVoucherRoutes } from "./backend/mobileVouchers.js";
import { registerMobileInstantRoutes } from "./backend/mobileInstantBundle.js";
import { registerMobileRewardRoutes, startMonthlyRewards } from "./backend/mobileRewards.js";
import { awardLoyalty, registerMobileLoyaltyRoutes, startLoyalty } from "./backend/mobileLoyalty.js";
import { registerMobileProfileRoutes } from "./backend/mobileProfile.js";
import { registerMobileTestimonialRoutes } from "./backend/mobileTestimonials.js";
import { registerMobileNotificationRoutes, startNotifier } from "./backend/mobileNotifications.js";
import { registerMobilePushRoutes } from "./backend/mobilePush.js";
import { routeFor, swiftOfferFor } from "./backend/deliveryRouting.js";
import { registerMobileRecipientRoutes } from "./backend/mobileRecipients.js";
import { SWIFT_BASE, swiftConfigured, swiftHeaders } from "./backend/swiftdata.js";
import { registerAdminDiagnostics, registerAdminNotFound, requireAdminEmail } from "./backend/adminAuth.js";
import { registerMobilePriceRoutes } from "./backend/mobilePrices.js";
import { registerMobileOrderActionRoutes } from "./backend/mobileOrderActions.js";

import { markWork, touch } from "./backend/scheduler.js";
import { memo } from "./backend/memo.js";
import { canonicalStatus } from "./backend/mobileSwiftOrders.js";
import { registerMobilePreferenceRoutes } from "./backend/mobilePreferences.js";
import { build as buildPriceCatalog } from "./backend/mobilePrices.js";
import { registerBundleStockRoutes } from "./backend/bundleStock.js";
import { registerAnnouncementRoutes } from "./backend/mobileAnnouncement.js";
import { registerEventRoutes } from "./backend/mobileEvents.js";

//=================================
// MOBILE PRODUCTS
//=================================
import { registerMobileProductRoutes } from "./backend/mobileProducts.js";
import { registerEbookRoutes } from "./backend/mobileEbooks.js";
import { registerReferralRoutes, startReferrals } from "./backend/mobileReferrals.js";

import { registerRequestRoutes } from "./backend/mobileRequests.js";
//=================================
// MOBILE PRODUCTS ENDS
//=================================

// FOOTBALL LIVE SCORE ROUTE
import { registerFootballRoutes } from "./backend/footballScores.js";
//=================================

const MOBILE_RETURN_URL =
  process.env.MOBILE_RETURN_URL ||
  "https://ecodata-app.onrender.com/api/mobile/paystack-return";

dotenv.config();

startOrderSyncJob();

// --dirname for ES modules
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Initialize Express
const app = express();

// Middleware
app.use(cors());


// Web Origins
const webOrigins = (process.env.WEB_ORIGINS || "").split(",").map((s) => s.trim()).filter(Boolean);
const webCors = cors({
  origin: (origin, cb) => cb(null, !origin || webOrigins.includes(origin)), // the app has no origin, so it is unaffected
  allowedHeaders: ["Authorization", "Content-Type", "X-Client"],
  methods: ["GET", "POST", "PUT", "DELETE", "OPTIONS"],
  maxAge: 86400,
});

app.use("/api/mobile", webCors);
app.use("/api/me", webCors);
// Web orgin ends

// capture raw body
app.use(
  bodyParser.json({
    verify: (req, res, buf) => {
      req.rawBody = buf;
    },
  }),
);

app.set("trust proxy", 1); // Render sits behind a proxy
app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(express.static(path.join(__dirname, "react-dist")));


// ecodata store upp.use()
app.use(initializeClerk);

// ROUTES
app.use("/api/validate-recipient", validateRecipientRoute);
app.use("/api/restrictions/validate", restrictionsRoute);
app.use("/api/paystack/webhook", paystackWebhookRouter);

//================================
// SWIFTDATA CATALOG CHECK
//================================
app.get("/api/swiftdata/v2/catalog", async (req, res) => {
  try {
    const offers = await getSwiftDataCatalog(req.query.network);

    return res.json({
      success: true,
      offers,
    });
  } catch (error) {
    console.error("SwiftData v2 catalogue error:", {
      status: error.providerHttpStatus ?? error.response?.status,
      code: error.providerResponse?.error?.code,
      message: error.message,
    });

    return res
      .status(error.providerHttpStatus || error.response?.status || 502)
      .json({
        success: false,
        code: error.providerResponse?.error?.code || null,
        message:
          error.providerResponse?.error?.message ||
          "Unable to retrieve SwiftData packages.",
      });
  }
});

app.use("/api/admin", adminRoute);
app.use("/admin/mobile", mobileAdmin);
app.use("/api/admin", syncOrderRoute);
app.use("/api/verify-payment", exclusiveAgentRoute);
app.use("/api/afa", afaRegisterRouter(verifyPaystack));
app.use("/api/afa/status", afaStatusRouter);
// GET  /:id
app.use("/api/live-order-status", swiftDataOrderStatusPolling);
// POST /  (the poller)
app.use("/api/v2/orders/status", swiftDataOrderStatusPolling);
app.use("/api/vouchers", getVoucherRouter);
app.use("/api/vouchers", postVoucherRouter);



//========================
// VENDOR MANAGEMENT ROUTES
//========================
app.use("/api/admin/vendor", vendorManagementRouter);
app.use("/api/vendor-status", vendorStatusRouter);
app.use("/api/admin/vendor", vendorSettingsRouter);
app.use("/api/verify-recipient", dataMartRecipientVerificationRoute);
app.use("/webhook", webhookRouter);

app.use("/api/initiate-subscription", subscriptionRouter);
app.use("/api/create-store", storeRouter);

app.use("/api/creator/products", createProductRouter);
app.use("/api/creator/dashboard", createProductRouter);
app.use("/api/creator/withdrawals", createProductRouter);
app.use("/api/creator/sales", createProductRouter);

// CLERK AUTHENTICATION TEST
app.use("/api/account", accountRouter);

app.get("/api/auth/me", requireAuth, (req, res) => {
  const { userId } = getAuth(req);

  return res.status(200).json({
    success: true,
    message: "Authentication successful,",
    user: {
      clerkUserId: userId,
    },
  });
});

// MOBILE APP USE
app.use("/api/me", mobileRouter);
app.use("/api/orders", mobileOrdersRouter);

// Adjust the import path to match your actual file.

app.get("/api/datamart/mashup/packages", async (req, res) => {
  try {
    const catalogue = await getDataMartMashupPackages();

    return res.json({
      success: true,
      ...catalogue,
    });
  } catch (error) {
    const status =
      error.providerHttpStatus === 403
        ? 403
        : error.providerHttpStatus === 429
          ? 429
          : 502;

    return res.status(status).json({
      success: false,
      code: error.providerResponse?.code || "MASHUP_CATALOGUE_ERROR",
      message:
        error.providerResponse?.message ||
        "Unable to load MashUp packages right now.",
    });
  }
});

// CHECK AUTHENTICATION ENDS

// USER PROFILE ROUTE
app.use("/api/profile", profileRouter);
// SELLER PROFILE ROUTE
app.use("/api/seller", sellerProfileRouter);
app.use("/api/seller/logo", sellerLogoRouter);
app.use("/api/seller/products", sellerProductsRouter);
app.use("/api/seller-settings", sellerSettingsRouter);

// ADMIN ROUTES
app.use("/api/admin", adminTestRouter);
app.use("/api/admin", adminAccessDashboardRouter);
app.use("/api/admin/sellers", adminSellersRouter);

// 🚨 Prevent duplicate orders (Memory Cache)
const processedOrders = new Map();

/*
  Structure:
  processedOrders.set(paymentReference, {
      status: "success" | "failed",
      response: {...}   // SwiftData response
  });
*/

async function verifyPaystack(paymentReference, retries = 3) {
  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      const verification = await axios.get(
        `https://api.paystack.co/transaction/verify/${paymentReference}`,
        {
          headers: {
            Authorization: `Bearer ${process.env.PAYSTACK_SECRET_KEY}`,
          },
          timeout: 15000,
        },
      );

      console.log(`✅ Paystack verified on attempt ${attempt}`);

      return verification;
    } catch (err) {
      console.log(`⚠️ Paystack verify attempt ${attempt}/${retries} failed`);

      if (attempt === retries) {
        throw err;
      }

      await new Promise((resolve) => setTimeout(resolve, 2000));
    }
  }
}



// Mobile: one quick look. "Not found" only means the buyer has not paid (yet), and the app asks again.
async function verifyMobilePayment(reference) {
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const r = await axios.get(
        `https://api.paystack.co/transaction/verify/${encodeURIComponent(reference)}`,
        {
          headers: {
            Authorization: `Bearer ${process.env.PAYSTACK_SECRET_KEY}`,
          },
          timeout: 8000,
        },
      );
      return r?.data?.status === true ? r.data.data : null; // the transaction, or null
    } catch (err) {
      const code = err.response?.status;
      if (code === 400 || code === 404) return null; // not paid yet, or not created yet
      if (attempt === 2) throw err; // network error, timeout, 429 or 5xx: the route answers 500
      await new Promise((resolve) => setTimeout(resolve, 700));
    }
  }
}


// Does Paystack's record match this checkout? Reference, currency and amount must all agree.
function paymentMatches(checkout, tx) {
  return (
    tx?.status === "success" &&
    tx?.reference === checkout.reference &&
    tx?.currency === "GHS" &&
    Number(tx?.amount) === Math.round(Number(checkout.amount) * 100)
  );
}


// ==========================
// AIRTIME & AFA route mount
//===========================

// Polling that runs by itself (price lists, the ranking) must not count as "someone is here"
const AMBIENT = new Set(["/api/mobile/prices", "/api/mobile/leaderboard", "/api/mobile/orders/live", "/api/mobile/testimonials", "/health", "api/mobile/products", "/api/mobile/football/matches", "/api/mobile/ebooks", "/api/mobile/announcements", "/api/mobile/events"]);


app.use((req, res, next) => {
  if (!AMBIENT.has(req.path)) {
    touch();
    // an order, a top-up or a registration means vendors must be asked about it for the next 2 hours
    if (req.method === "POST" && /\/(checkout|instant|airtime|afa|vouchers)/.test(req.path)) markWork(2);
  }
  next();
});

app.get("/health", (req, res) => res.json({ ok: true })); // never touches the database


registerMobileAirtimeRoutes(app, { verifyMobilePayment, paymentMatches });
registerMobileAfaRoutes(app, { verifyMobilePayment, paymentMatches });
registerMobileVoucherRoutes(app, { verifyMobilePayment, paymentMatches });
registerMobileInstantRoutes(app, { verifyMobilePayment, paymentMatches });
registerMobileRewardRoutes(app, { placeLine: fulfillMobileDataMartLine });
startMonthlyRewards(fulfillMobileDataMartLine);
registerMobileLoyaltyRoutes(app, { placeLine: fulfillMobileDataMartLine });
startLoyalty(fulfillMobileDataMartLine);
registerMobileRecipientRoutes(app, {adminGuard: requireAdminEmail});

registerMobileProfileRoutes(app);
registerMobileTestimonialRoutes(app);
registerMobilePushRoutes(app);
registerMobileNotificationRoutes(app);
startNotifier(syncSoon);

registerAdminDiagnostics(app);

registerMobileTestimonialRoutes(app, { adminGuard: requireAdminEmail });
registerMobileNotificationRoutes(app, { adminGuard: requireAdminEmail });

registerMobilePriceRoutes(app);
registerBundleStockRoutes(app, { adminGuard: requireAdminEmail, buildCatalog: buildPriceCatalog });
registerMobilePreferenceRoutes(app, { adminGuard: requireAdminEmail });

//=================================
// REGISTER MOBILE PRODUCTS
//=================================
registerAdminOrderRoutes(app, { adminGuard: requireAdminEmail });
registerAnnouncementRoutes(app, { adminGuard: requireAdminEmail });
registerMobileProductRoutes(app, { adminGuard: requireAdminEmail });
registerEventRoutes(app, { adminGuard: requireAdminEmail });
registerAdminNotFound(app);
registerMobileOrderActionRoutes(app);
registerRequestRoutes(app, { adminGuard: requireAdminEmail });


// EBOOKS SHOP & AFFILIATE
registerEbookRoutes(app, { adminGuard: requireAdminEmail });
registerReferralRoutes(app, { adminGuard: requireAdminEmail });
startReferrals();

// FOOTER LIVE SCORES
registerFootballRoutes(app, { adminGuard: requireAdminEmail })


/* =========================================
    SWIFTDATA V2 — BUY DATA
    POST /orders
============================================*/

export async function handleSwiftDataBuyDataRequest({
  network,
  recipient,
  pkg,
  size,
  paymentReference,
}) {
  const reference = String(paymentReference || "").trim();
  const phone = String(recipient || "").trim();

  const capacity = Number(size);

  // 1. Validate required fields.
  if (
    !network ||
    !phone ||
    !reference ||
    size === undefined ||
    size === null ||
    !Number.isFinite(capacity) ||
    capacity <= 0
  ) {
    return {
      ok: false,
      status: 400,
      body: {
        success: false,
        message: "Missing or invalid order fields.",
      },
    };
  }

  // 2. Prevent duplicate requests.
  // A previous timeout or in-progress request must not
  // trigger another provider purchase automatically.
  const existingOrder = processedOrders.get(reference);

  if (existingOrder) {
    if (
      existingOrder.status === "processing" ||
      existingOrder.status === "unknown"
    ) {
      return {
        ok: true,
        status: 202,
        body: {
          success: true,
          pendingReconciliation: true,
          message:
            "This payment is already being processed or checked. Please do not submit it again.",
          order: existingOrder.response,
        },
      };
    }

    return {
      ok: existingOrder.status === "completed",
      status: existingOrder.status === "completed" ? 200 : 409,
      body:
        existingOrder.status === "completed"
          ? {
              success: true,
              message: "Order already processed.",
              order: existingOrder.response,
            }
          : {
              success: false,
              message:
                "This payment reference has already been processed or requires reconciliation. Please contact support if necessary.",
              order: existingOrder.response,
            },
    };
  }

  // Reserve the payment reference synchronously before
  // awaiting Paystack or SwiftData.
  processedOrders.set(reference, {
    status: "processing",
    response: {
      paymentReference: reference,
      orderStatus: "processing",
    },
  });

  try {
    // 3. Verify payment with Paystack.
    const verification = await verifyPaystack(reference);
    const transaction = verification?.data?.data;

    if (
      transaction?.status !== "success" ||
      transaction.reference !== reference
    ) {
      processedOrders.set(reference, {
        status: "failed",
        response: {
          paymentReference: reference,
          message: "Payment verification failed.",
        },
      });

      return {
        ok: false,
        status: 400,
        body: {
          success: false,
          message: "Payment verification failed or reference mismatched.",
        },
      };
    }

    // 4. Validate the amount in pesewas.
    const amountPesewas = Number(transaction.amount);

    if (!Number.isFinite(amountPesewas) || amountPesewas <= 0) {
      processedOrders.set(reference, {
        status: "failed",
        response: {
          paymentReference: reference,
          message: "Invalid payment amount.",
        },
      });

      return {
        ok: false,
        status: 400,
        body: {
          success: false,
          message: "Invalid payment amount.",
        },
      };
    }

    const amountGHS = amountPesewas / 100;

    // Preserve EcoData's existing selling-price validation.
    const priceCheck = verifySellingPrice(network, size, amountGHS);

    if (!priceCheck.valid) {
      processedOrders.set(reference, {
        status: "failed",
        response: {
          paymentReference: reference,
          message: priceCheck.message,
        },
      });

      return {
        ok: false,
        status: 400,
        body: {
          success: false,
          message: priceCheck.message,
        },
      };
    }

    console.log("SwiftData v2 payment verified:", {
      paymentReference: reference,
      priceType: priceCheck.priceType,
      expectedPrice: priceCheck.expectedPrice,
      actualAmountGHS: amountGHS,
    });

    // 5. Configure the v2 base URL.
    // Set SWIFT_BASE_URL in Render to:
    // https://api.swiftdata-link.com/v2
    const swiftBase = (
      process.env.SWIFT_BASE_URL || "https://api.swiftdata-link.com/v2"
    ).replace(/\/+$/, "");

    const apiKey = process.env.SWIFT_API_KEY;

    if (!apiKey) {
      // No provider request has been made, so this is not
      // an uncertain provider purchase.
      processedOrders.set(reference, {
        status: "failed",
        response: {
          paymentReference: reference,
          message: "SwiftData API key is not configured.",
        },
      });

      return {
        ok: false,
        status: 500,
        body: {
          success: false,
          message: "Data provider is not configured.",
        },
      };
    }

    // 6. Find the correct package in the SwiftData v2 catalogue.
    const selectedPackage = await findSwiftDataPackage(network, size, pkg);

    const orderData = {
      msisdn: phone,
      data: selectedPackage.sizeLabel,
      reference,
    };

    if (selectedPackage.offerSlug) {
      orderData.offerSlug = selectedPackage.offerSlug;
    } else if (selectedPackage.offerId) {
      orderData.offerId = selectedPackage.offerId;
    } else {
      throw new Error("No valid SwiftData offer identifier was found.");
    }

    console.log("Submitting SwiftData v2 order:", {
      paymentReference: reference,
      network,
      data: selectedPackage.sizeLabel,
      offerSlug: selectedPackage.offerSlug,
      offerId: selectedPackage.offerId,
    });

    // 7. Submit the order to SwiftData v2.
    const swiftRes = await axios.post(`${swiftBase}/orders`, orderData, {
      headers: {
        "X-API-Key": apiKey,
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      timeout: 20000,
    });

    const providerBody = swiftRes.data;
    const providerOrder = providerBody?.data;

    if (providerBody?.success !== true || !providerOrder) {
      processedOrders.set(reference, {
        status: "unknown",
        response: {
          paymentReference: reference,
          providerResponse: providerBody || null,
        },
      });

      return {
        ok: false,
        status: 502,
        body: {
          success: false,
          pendingReconciliation: true,
          message:
            "The provider response could not be confirmed. Please do not retry this payment.",
        },
      };
    }

    // SwiftData accepting an order does not necessarily mean
    // the bundle has already been delivered.
    const order = {
      ...providerOrder,
      paymentReference: reference,
      network,
      recipient: phone,
      size: capacity,
      offerSlug: selectedPackage.offerSlug || null,
      offerId: selectedPackage.offerId || null,
    };

    processedOrders.set(reference, {
      status: "processing",
      response: order,
    });

    console.log("SwiftData v2 order accepted:", {
      paymentReference: reference,
      providerReference:
        providerOrder.reference || providerOrder.clientReference || null,
      status: canonicalStatus(
        providerOrder.status || providerOrder.orderStatus,
        "processing"
      ),
    });

    return {
      ok: true,
      status: 201,
      body: {
        success: true,
        message: "Bundle order submitted successfully.",
        order,
      },
    };
  } catch (err) {
    const providerStatus = err.response?.status ?? null;
    const providerBody = err.response?.data ?? null;

    console.error("SwiftData v2 purchase error:", {
      paymentReference: reference,
      providerStatus,
      providerCode: providerBody?.error?.code ?? null,
      message: err.message,
    });

    // Once the provider request may have been sent, a timeout,
    // network failure, or server error can leave the purchase
    // outcome uncertain. Never blindly retry the purchase.
    const uncertain =
      !err.response ||
      err.code === "ECONNABORTED" ||
      err.code === "ETIMEDOUT" ||
      providerStatus >= 500 ||
      providerStatus === 499;

    if (uncertain) {
      const savedResponse = {
        paymentReference: reference,
        providerStatus,
        providerCode: providerBody?.error?.code ?? null,
        message:
          "The provider outcome is uncertain. Reconcile the order before retrying.",
      };

      processedOrders.set(reference, {
        status: "unknown",
        response: savedResponse,
      });

      return {
        ok: false,
        status: 504,
        body: {
          success: false,
          pendingReconciliation: true,
          message:
            "We could not confirm the order status. Please do not pay again or retry this order yet.",
          order: savedResponse,
        },
      };
    }

    // Definite provider rejection.
    processedOrders.set(reference, {
      status: "failed",
      response: {
        paymentReference: reference,
        providerStatus,
        providerResponse: providerBody,
      },
    });

    return {
      ok: false,
      status:
        providerStatus >= 400 && providerStatus < 500 ? providerStatus : 502,
      body: {
        success: false,
        message:
          providerBody?.error?.message || "SwiftData rejected the order.",
        code: providerBody?.error?.code || null,
      },
    };
  }
}

// POST route
app.post("/api/buy-data", async (req, res) => {
  const { network, recipient, package: pkg, size, paymentReference } = req.body;
  const result = await handleSwiftDataBuyDataRequest({
    network,
    recipient,
    pkg,
    size,
    paymentReference,
  });

  console.log("🔥 handleSwiftDataBuyDataRequest result:", result);

  return res.status(result.status).json(result.body);
});

// GET route
app.get("/api/buy-data", async (req, res) => {
  const {
    network,
    recipient,
    package: pkg,
    size,
    paymentReference,
  } = req.query;
  const result = await handleSwiftDataBuyDataRequest({
    network,
    recipient,
    pkg,
    size,
    paymentReference,
  });
  return res.status(result.status).json(result.body);
});

/**
 * SwiftData bulk status helper
 * SWIFT_BASE_URL should be:
 * https://api.swiftdata-link.com/v2
 */
async function fetchSwiftDataBulkStatus(identifiers) {
  const base = process.env.SWIFT_BASE_URL?.replace(/\/+$/, "");
  const apiKey = process.env.SWIFT_API_KEY;

  if (!base || !apiKey) {
    throw new Error("SwiftData base URL or API key is not configured.");
  }

  const response = await axios.post(
    `${base}/orders/status`,
    { identifiers },
    {
      headers: {
        "X-API-Key": apiKey,
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      timeout: 15000,
    },
  );

  return response.data;
}

// New bulk status route
app.post("/api/v2/orders/status", async (req, res) => {
  try {
    const { identifiers } = req.body || {};

    if (
      !Array.isArray(identifiers) ||
      identifiers.length === 0 ||
      identifiers.some((id) => typeof id !== "string" || !id.trim())
    ) {
      return res.status(400).json({
        success: false,
        message: "A non-empty identifiers array is required.",
      });
    }

    if (identifiers.length > 200) {
      return res.status(400).json({
        success: false,
        message: "A maximum of 200 identifiers can be checked per request.",
      });
    }

    // Remove duplicate references and trim whitespace.
    const uniqueIdentifiers = [...new Set(identifiers.map((id) => id.trim()))];

    const data = await fetchSwiftDataBulkStatus(uniqueIdentifiers);

    if (data?.success === false) {
      return res.status(502).json({
        success: false,
        message: data.message || "SwiftData status lookup failed.",
        details: data,
      });
    }

    // Preserve the provider's separate orders, groups and missing buckets.
    const result = data?.data ?? data;

    return res.json({
      success: true,
      orders: result?.orders ?? [],
      groups: result?.groups ?? [],
      missing: result?.missing ?? [],
    });
  } catch (error) {
    console.error(
      "SwiftData bulk status error:",
      error.response?.data || error.message,
    );

    return res.status(error.response?.status || 502).json({
      success: false,
      message: "Error fetching SwiftData order statuses.",
      error: error.response?.data || error.message,
    });
  }
});

// Backward-compatible single-order route.
// Existing frontend calls can continue using this URL.
app.get("/api/v2/orders/status/:orderIdOrRef", async (req, res) => {
  const orderIdOrRef = req.params.orderIdOrRef?.trim();

  if (!orderIdOrRef) {
    return res.status(400).json({
      success: false,
      message: "Missing order ID or reference.",
    });
  }

  try {
    const data = await fetchSwiftDataBulkStatus([orderIdOrRef]);
    const result = data?.data ?? data;

    if (data?.success === false) {
      return res.status(502).json({
        success: false,
        message: data.message || "Failed to fetch order status.",
        details: data,
      });
    }

    const orders = result?.orders ?? [];
    const groups = result?.groups ?? [];
    const missing = result?.missing ?? [];

    // Preserve the old { success, order } response shape.
    if (orders.length > 0) {
      return res.json({
        success: true,
        order: orders[0],
      });
    }

    // The identifier may refer to a bulk-purchase group.
    if (groups.length > 0) {
      return res.json({
        success: true,
        group: groups[0],
      });
    }

    return res.status(404).json({
      success: false,
      message: "SwiftData did not find this order or group.",
      missing,
    });
  } catch (error) {
    console.error(
      "SwiftData single status error:",
      error.response?.data || error.message,
    );

    return res.status(error.response?.status || 502).json({
      success: false,
      message: "Error fetching SwiftData order status.",
      error: error.response?.data || error.message,
    });
  }
});

/* =========================================
   DATAMART PURCHASE ROUTE
   POST /api/datamart/buy-data
========================================= */

app.post("/api/datamart/buy-data", async (req, res) => {
  const { network, recipient, package: pkg, size, paymentReference } = req.body;

  try {
    const result = await handleDataMartBuyDataRequest(
      {
        network,
        recipient,
        pkg,
        size,
        paymentReference,
      },
      {
        verifyPaystack,
        processedOrders,
      },
    );

    console.log(
      "DataMart purchase result:",
      result.status,
      result.body?.message,
    );

    return res.status(result.status).json(result.body);
  } catch (error) {
    console.error("DataMart route error:", error.message);

    return res.status(500).json({
      success: false,
      message: "Unable to process the DataMart order.",
    });
  }
});

app.get("/api/datamart/order-status/:reference", async (req, res) => {
  const reference = String(req.params.reference || "").trim();

  if (!reference) {
    return res.status(400).json({
      success: false,
      message: "DataMart order reference is required.",
    });
  }

  try {
    // Fetch the latest status directly from DataMart.
    const result = await getDataMartOrderStatus(reference);

    if (result?.status !== "success" || !result?.data) {
      return res.status(502).json({
        success: false,
        provider: "datamart",
        message: "DataMart returned an invalid status response.",
      });
    }

    const providerOrder = result.data;

    // DataMart returns orderStatus inside result.data.
    const rawStatus = String(providerOrder.orderStatus || "")
      .trim()
      .toLowerCase();

    const statusMap = {
      completed: "completed",
      delivered: "completed",
      success: "completed",
      successful: "completed",
      failed: "failed",
      cancelled: "failed",
      canceled: "failed",
      rejected: "failed",
      refunded: "refunded",
      pending: "processing",
      waiting: "processing",
      processing: "processing",
      in_progress: "processing",
      "in progress": "processing",
    };

    const normalizedStatus = statusMap[rawStatus];

    if (!normalizedStatus) {
      console.warn("Unknown DataMart order status:", rawStatus);

      return res.json({
        success: true,
        provider: "datamart",
        source: "provider",
        order: {
          orderReference: providerOrder.reference || reference,
          status: "processing",
          providerStatus: rawStatus || null,
        },
      });
    }

    return res.json({
      success: true,
      provider: "datamart",
      source: "provider",
      order: {
        orderReference: providerOrder.reference || reference,
        status: normalizedStatus,
        providerStatus: rawStatus,
        updatedAt: providerOrder.updatedAt || null,
      },
    });
  } catch (error) {
    console.error("DataMart status route failed:", {
      reference,
      httpStatus: error.providerHttpStatus,
      providerResponse: error.providerResponse,
      message: error.message,
    });

    return res.status(502).json({
      success: false,
      provider: "datamart",
      message: "Unable to retrieve the latest DataMart order status.",
    });
  }
});

/* =========================================
   ECODATA MOBILE CHECKOUT
   Separate from the existing website flow
========================================= */

app.post("/api/mobile/checkout/confirm", async (req, res) => {
  try {
    const { userId } = getAuth(req);

    if (!userId) {
      return res.status(401).json({
        success: false,
        message: "Please sign in again.",
      });
    }

    const { reference, lines } = req.body ?? {};

    if (
      typeof reference !== "string" ||
      !reference.trim() ||
      !Array.isArray(lines) ||
      lines.length === 0 ||
      lines.length > 50
    ) {
      return res.status(400).json({
        success: false,
        message: "Invalid payment reference or checkout items.",
      });
    }

    const checkoutReference = reference.trim();

    // Verify payment with Paystack first.
    const tx = await verifyMobilePayment(checkoutReference);

    if (
      !tx ||
      tx.status !== "success" ||
      tx.reference !== checkoutReference ||
      String(tx.currency).toUpperCase() !== "GHS"
    ) {
      return res.status(402).json({
        success: false,
        status: "pending",
        message: "Successful payment has not been verified yet.",
      });
    }

 // Use the prices supplied by the mobile app.
// Validate every price before calculating the checkout total.
const pricedLines = lines.map((line) => {
  if (
    !line ||
    typeof line.network !== "string" ||
    typeof line.package !== "string" ||
    !String(line.size ?? "").trim() ||
    typeof line.phone !== "string" ||
    !/^\d{10}$/.test(line.phone)
  ) {
    throw new Error("One or more checkout items are invalid.");
  }

  const price = Number(line.price);

  if (!Number.isFinite(price) || price <= 0) {
    throw new Error("One or more checkout prices are invalid.");
  }

  return {
    package: line.package,
    network: line.network,
    size: String(line.size),
    phone: line.phone,
    price: Number(price.toFixed(2)),
  };
});

const subtotalGhs = Number(
  pricedLines
    .reduce((sum, line) => sum + line.price, 0)
    .toFixed(2),
);

const paymentFeeGhs = Number(
  (subtotalGhs * 0.0195).toFixed(2),
);

const totalGhs = Number(
  (subtotalGhs + paymentFeeGhs).toFixed(2),
);

const expectedPesewas = Math.round(totalGhs * 100);
const paidPesewas = Number(tx.amount);

if (
  !Number.isFinite(paidPesewas) ||
  paidPesewas !== expectedPesewas
) {
  console.error("[EcoData mobile checkout] Amount mismatch", {
    reference: checkoutReference,
    subtotalGhs,
    paymentFeeGhs,
    totalGhs,
    expectedPesewas,
    paidPesewas,
  });

  return res.status(400).json({
    success: false,
    message: "Payment amount does not match the checkout total.",
  });
}
    // Save the verified transaction using its real Paystack reference.
    await sql`
      INSERT INTO public.checkouts (
        reference,
        clerk_user_id,
        lines,
        amount,
        status,
        created_at,
        updated_at
      )
      VALUES (
        ${checkoutReference},
        ${userId},
        ${JSON.stringify(pricedLines)}::jsonb,
        ${totalGhs},
        'pending',
        NOW(),
        NOW()
      )
      ON CONFLICT (reference) DO NOTHING
    `;

    // Existing function claims the pending checkout and fulfills it.
    const result = await fulfillMobileCheckout(
      checkoutReference,
      userId,
      paidPesewas,
    );


// Fetch persisted order results, including SwiftData responses.
    const orderRows = await sql`
      SELECT
        id,
        checkout_ref,
        line_no,
        package,
        vendor,
        network,
        size,
        phone,
        vendor_ref,
        status,
        created_at,
        delivered_at
      FROM public.orders
      WHERE checkout_ref = ${checkoutReference}
        AND clerk_user_id = ${userId}
      ORDER BY line_no ASC
    `;

    const [checkoutRow] = await sql`
      SELECT status
      FROM public.checkouts
      WHERE reference = ${checkoutReference}
        AND clerk_user_id = ${userId}
      LIMIT 1
    `;

    const finalStatus = checkoutRow?.status || result.status;

    return res.json({
      success: ["fulfilled", "processing"].includes(finalStatus),
      status: finalStatus,
      reference: checkoutReference,
      message: result.message,
      orders: orderRows.map((order) => ({
        id: order.id,
        lineNo: order.line_no,
        package: order.package,
        vendor: order.vendor,
        network: order.network,
        size: order.size,
        phone: order.phone,
        vendorReference: order.vendor_ref,
        status: order.status,
        createdAt: order.created_at,
        deliveredAt: order.delivered_at,
      })),
    });


  } catch (error) {
    console.error(
      "[EcoData mobile checkout confirmation]",
      error.response?.data || error.message,
    );

    return res.status(500).json({
      success: false,
      message: "Unable to confirm payment right now.",
    });
  }
});




app.post("/api/mobile/confirm-payment", async (req, res) => {
  try {
    const { userId } = getAuth(req);

    if (!userId) {
      return res.status(401).json({
        success: false,
        message: "Please sign in again.",
      });
    }

    const { reference, lines } = req.body ?? {};

    if (
      typeof reference !== "string" ||
      !reference.trim() ||
      !Array.isArray(lines) ||
      lines.length === 0
    ) {
      return res.status(400).json({
        success: false,
        message: "Payment reference and checkout items are required.",
      });
    }

    // 1. Verify the actual Paystack transaction.
    const transaction = await verifyMobilePayment(reference.trim());

    if (!transaction) {
      return res.status(202).json({
        success: false,
        pending: true,
        message: "Payment is not confirmed yet. Please check again shortly.",
      });
    }

    if (
      transaction.status !== "success" ||
      transaction.reference !== reference.trim() ||
      String(transaction.currency).toUpperCase() !== "GHS"
    ) {
      return res.status(400).json({
        success: false,
        message: "Payment could not be verified.",
      });
    }

    // 2. Recalculate prices on the server; never trust app-submitted prices.
    const pricedLines = lines.map((line) => {
      const price = getMobileSellingPrice(
        line.network,
        line.size,
        line.package,
      );

      if (!Number.isFinite(price) || price <= 0) {
        throw new Error("Invalid bundle or price.");
      }

      if (!line.phone || !line.network || !line.size || !line.package) {
        throw new Error("A checkout item is missing required details.");
      }

      return {
        network: String(line.network),
        size: String(line.size),
        package: String(line.package),
        phone: String(line.phone),
        price,
      };
    });

    const total = Number(
      pricedLines.reduce((sum, line) => sum + line.price, 0).toFixed(2),
    );

    // Paystack reports amounts in pesewas; Neon stores the total in GHS.
    const paidAmountPesewas = Number(transaction.amount);
    const expectedPesewas = Math.round(total * 100);

    if (
      !Number.isSafeInteger(paidAmountPesewas) ||
      paidAmountPesewas !== expectedPesewas
    ) {
      return res.status(400).json({
        success: false,
        message: "The verified payment amount does not match the order total.",
      });
    }

    // 3. Save the checkout only after successful payment verification.
    // The reference here is the actual Paystack reference.
    const inserted = await sql`
      INSERT INTO public.checkouts (
        reference,
        clerk_user_id,
        lines,
        amount,
        status,
        created_at,
        updated_at
      )
      VALUES (
        ${reference.trim()},
        ${userId},
        ${JSON.stringify(pricedLines)}::jsonb,
        ${total},
        'pending',
        NOW(),
        NOW()
      )
      ON CONFLICT (reference) DO NOTHING
      RETURNING reference, amount, status
    `;

    if (!inserted.length) {
      // A retry may arrive after the first request already saved the checkout.
      const existing = await sql`
        SELECT reference, amount, status
        FROM public.checkouts
        WHERE reference = ${reference.trim()}
          AND clerk_user_id = ${userId}
        LIMIT 1
      `;

      if (!existing.length) {
        return res.status(409).json({
          success: false,
          message:
            "This payment reference is already associated with another checkout.",
        });
      }

      if (Math.round(Number(existing[0].amount) * 100) !== paidAmountPesewas) {
        return res.status(409).json({
          success: false,
          message: "The saved checkout amount does not match the payment.",
        });
      }

      if (existing[0].status !== "pending") {
        return res.json({
          success: true,
          reference: existing[0].reference,
          status: existing[0].status,
          message: "This payment has already been processed.",
        });
      }
    }

    // 4. Claim the pending checkout and submit its orders.
    const result = await fulfillMobileCheckout(
      reference.trim(),
      userId,
      paidAmountPesewas,
    );

    return res.status(result.status === "not_found" ? 404 : 200).json({
      success: Boolean(result.success),
      reference: reference.trim(),
      status: result.status,
      message: result.message,
      orders: result.orders ?? [],
    });
  } catch (error) {
    console.error("[Mobile confirm payment]", error);

    return res.status(500).json({
      success: false,
      message:
        "Unable to confirm payment and process your order. Please retry.",
    });
  }
});




//================================
// FULFILL CHECKOUT
//================================
async function fulfillMobileCheckout(reference, userId, paidAmountPesewas) {
  // Atomically claim this checkout. Only one request can claim it.
  const claimed = await sql`
    UPDATE checkouts
    SET status = 'processing', updated_at = NOW()
    WHERE reference = ${reference}
      AND clerk_user_id = ${userId}
      AND status = 'pending'
      AND ROUND(amount * 100) = ${paidAmountPesewas}
    RETURNING reference, clerk_user_id, lines, amount
  `;

  if (!claimed.length) {
    const existing = await sql`
      SELECT status
      FROM checkouts
      WHERE reference = ${reference}
        AND clerk_user_id = ${userId}
      LIMIT 1
    `;

    return {
      status: existing[0]?.status || "not_found",
      message: "This checkout has already been claimed or cannot be processed.",
    };
  }

  const checkout = claimed[0];
  const lines = checkout.lines;

  try {
    if (!Array.isArray(lines) || lines.length === 0) {
      throw new Error("Checkout contains no order lines.");
    }

   
// What each MTN delivery option is called (for the record). Telecel and AirtelTigo use their own names.
    const MTN_PACKAGE_NAME = {
      normal: "mtn_data_normal_delivery",
      express: "mtn_data_express_delivery",
      verified: "mtn_verified_numbers",
    };

    // Persist every order before attempting provider fulfillment.
    const rows = lines.map((line, i) => {
      const lineNo = i + 1;
      const route = routeFor(line);

      return {
        lineNo,
        vendor: route.vendor,
        package: String(line.package),
        packageName: route.packageName ?? MTN_PACKAGE_NAME[String(line.package).toLowerCase()] ?? null,
        network: String(line.network),
        size: String(line.size),
        price: Number(line.price),
        phone: String(line.phone),
        paymentRef: `${reference}-${lineNo}`,
      };
    });

    await sql`
      INSERT INTO public.orders (
        id, clerk_user_id, checkout_ref, line_no, package, package_name, vendor,
        network, size, price, phone, payment_ref, status, created_at
      )
      SELECT
        gen_random_uuid(), ${userId}::text, ${reference}::text,
        t.line_no, t.package, t.package_name, t.vendor,
        t.network, t.size, t.price, t.phone, t.payment_ref, 'processing', NOW()
      FROM unnest(
        ${rows.map((r) => r.lineNo)}::int[],
        ${rows.map((r) => r.package)}::text[],
        ${rows.map((r) => r.packageName)}::text[],
        ${rows.map((r) => r.vendor)}::text[],
        ${rows.map((r) => r.network)}::text[],
        ${rows.map((r) => r.size)}::text[],
        ${rows.map((r) => r.price)}::numeric[],
        ${rows.map((r) => r.phone)}::text[],
        ${rows.map((r) => r.paymentRef)}::text[]
      ) AS t(line_no, package, package_name, vendor, network, size, price, phone, payment_ref)
      ON CONFLICT (checkout_ref, line_no) DO NOTHING
    `;
  
    // Process up to 5 single vendor orders concurrently.
    const runLine = async (line, index) => {
      const lineNo = index + 1;
      const route = routeFor(line);
      const vendor = route.vendor;

      try {
        if (vendor === "datamart") {
          const savedOrder = await fulfillMobileDataMartLine({
            checkoutReference: reference,
            lineNo,
            line,
          });

          return {
            lineNo,
            vendor,
            status: savedOrder.status,
            vendorReference: savedOrder.vendor_ref,
          };
        }

        // Telecel and AirtelTigo on SwiftData: their own package names, the new function
        if (route.packageName) {
          const savedOrder = await fulfillMobileSwiftDataLine({
            checkoutReference: reference,
            lineNo,
            line,
          });

          return {
            lineNo,
            vendor,
            status: savedOrder.status,
            vendorReference: savedOrder.vendor_ref,
          };
        }

        // MTN on SwiftData: your existing function
        const providerOrder = await submitMobileSwiftDataOrder({
          network: line.network,
          recipient: line.phone,
          pkg: line.package,
          size: line.size,

          // Keep this reference stable for this checkout line.
          paymentReference: `${reference}-${lineNo}`,
        });

        const savedOrder = await updateMobileNeonOrder({
          checkoutReference: reference,
          lineNo,
          vendor: "swiftdata",
          vendorReference: providerOrder.vendorReference,
          status: providerOrder.status,
        });

        // This line used names that do not exist here, which threw after the order was placed
        console.info(
          "[EcoData App][CHECKOUT][ORDER_SAVED]",
          JSON.stringify({
            timeStamp: new Date().toISOString(),
            checkoutReference: reference,
            lineNo,
            vendor: "swiftdata",
            vendorReference: providerOrder.vendorReference ?? null,
            orderStatus: savedOrder.status,
          }),
        );

        return {
          lineNo,
          vendor: "swiftdata",
          status: savedOrder.status,
          vendorReference: savedOrder.vendor_ref,
        };
      } catch (error) {
        console.error(`[EcoData App][CHECKOUT][ORDER_ERROR] line ${lineNo} vendor ${vendor}:`, error);

        return {
          lineNo,
          vendor,
          status: "review",
          message: error.message || "Provider outcome requires reconciliation.",
        };
      }
    };

    // All DataMart lines of this checkout go out together in one bulk request.
    // A lone DataMart line keeps the single path.
    const martIdx = lines
      .map((_, i) => i)
      .filter((i) => routeFor(lines[i]).vendor === "datamart");
    const useBulk = martIdx.length >= 2;
    const singleIdx = lines.map((_, i) => i).filter((i) => !(useBulk && martIdx.includes(i)));

    // Starts right away and runs alongside the single orders below
    const bulkJob = useBulk
      ? fulfillMobileDataMartBulk({
          checkoutReference: reference,
          entries: martIdx.map((i) => ({ lineNo: i + 1, line: lines[i] })),
        })
          .then((saved) =>
            saved.map((o, k) => ({
              lineNo: martIdx[k] + 1,
              vendor: "datamart",
              status: o?.status ?? "review",
              vendorReference: o?.vendor_ref ?? null,
            })),
          )
          .catch((error) => {
            console.error(`Mobile bulk error for ${reference}:`, error.message);
            return martIdx.map((i) => ({
              lineNo: i + 1,
              vendor: "datamart",
              status: "review",
              message: "Provider outcome requires reconciliation.",
            }));
          })
      : Promise.resolve([]);

    const results = [];

    for (let i = 0; i < singleIdx.length; i += 5) {
      const batch = singleIdx.slice(i, i + 5);
      const batchResults = await Promise.all(batch.map((idx) => runLine(lines[idx], idx)));
      results.push(...batchResults);
    }

    results.push(...(await bulkJob));
    const allAccepted = results.every((result) =>
      ["processing", "pending", "delivered"].includes(result.status),
    );
    const checkoutStatus = allAccepted ? "fulfilled" : "review";

    // Each refused line's share of what was paid
    const subtotal = lines.reduce((s, l) => s + Number(l.price), 0);
    const refundDue = results
      .filter((r) => r.status === "failed" || r.status === "refunded")
      .reduce((sum, r) => {
        const l = lines[r.lineNo - 1];
        return sum + Number(checkout.amount) * (Number(l.price) / subtotal);
      }, 0);

    await sql`
      UPDATE checkouts
      SET status = ${checkoutStatus},
          refund_due = ${Math.round(refundDue * 100) / 100},
          updated_at = NOW()
      WHERE reference = ${reference}
        AND clerk_user_id = ${userId}
        AND status = 'processing'
    `;

    return {
      status: checkoutStatus,
      success: allAccepted,
      message: allAccepted
        ? "Payment confirmed and all orders submitted to their providers."
        : "Payment confirmed. Some orders need provider reconciliation.",
      orders: results,
    };
  } catch (error) {
    console.error("Mobile fulfillment error:", error);

    await sql`
      UPDATE checkouts
      SET status = 'review', updated_at = NOW()
      WHERE reference = ${reference}
        AND clerk_user_id = ${userId}
        AND status = 'processing'
    `;

    return {
      status: "review",
      message: "Payment received. The order needs a manual review.",
    };
  }
}

//===================================
// SUBMIT MOBILE ORDER
//===================================
function normalizeSwiftDataResponse(response) {
  const root = response?.data ?? response ?? {};
  const data = root?.data ?? root;

  const rawStatus = String(
    data?.status ??
    data?.orderStatus ??
    data?.order_status ??
    data?.state ??
    root?.status ??
    "",
  )
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, "_");
  
  let status = "pending";

  if ([
    "delivered",
    "completed",
    "complete",
    "successful",
    "success",
    "processed",
  ].includes(rawStatus,)
  ) {

    status = "delivered";
  } else if (
    [
      "processing",
      "in_progress",
      "inprogress",
      "on-hold",
      "verifying",
    ].includes(rawStatus,)
  ) {
    status = "processing";
  } else if(
    [
      "failed",
      "cancelled",
      "canceled",
      "rejected",
      "failure",
    ].includes(rawStatus,)
  ) {
    status = "failed";
  } else if (
    [
      "pending",
      "queued",
      "waiting",
      "accepted",
      "submitted",
      "initiated",
    ].includes(rawStatus)
  ) {
    status = "pending";
  }

  const reference =
    data?.orderReference ??
    data?.order_reference ??
    data?.reference ??
    data?.orderId ??
    data?.order_id ??
    data?.id ??
    null;

  return {
    success: root?.success === true ||
      response?.status === 200 ||
      response?.status === 201,
    status,
    providerStatus: rawStatus ||
      "unknown",
    reference: reference === null ? null : String(reference),
    data,
  };
}




// SwiftData's own id, wherever the response put it
export function pickSwiftId(payload) {
  const d = payload?.data ?? payload ?? {};
  let o = d.order?.order ?? d.order ?? d;
  if (Array.isArray(o?.orders)) o = o.orders[0] ?? o; // a one-line group
  const id = [o?.publicId, o?.orderId, o?.public_id, o?.id, o?.clientReference, o?.reference]
    .map((x) => (x == null ? "" : String(x).trim()))
    .find(Boolean);
  if (!id) console.error("[swiftdata] no order id in the response. Fields received:", Object.keys(o || {}).join(", "));
  return id || null;
}

async function submitMobileSwiftDataOrder({
  network,
  recipient,
  pkg,
  size,
  paymentReference,
}) {
  const phone = String(recipient ?? "").trim();
  const packageName = String(pkg ?? "")
    .trim()
    .toLowerCase();
  const reference = String(paymentReference ?? "").trim();

  if (!network || !phone || !packageName || !reference || !size) {
    throw new Error("Invalid mobile SwiftData order details.");
  }

  const swiftBase = (
    process.env.SWIFT_BASE_URL || "https://api.swiftdata-link.com/v2"
  ).replace(/\/+$/, "");

  if (!process.env.SWIFT_API_KEY) {
    throw new Error("SwiftData API key is not configured.");
  }

  const selectedPackage = await findSwiftDataPackage(
    network,
    size,
    packageName,
  );

  if (!selectedPackage) {
    throw new Error("The selected SwiftData package is unavailable.");
  }

  const payload = {
    msisdn: phone,
    data: String(selectedPackage.sizeLabel),
    reference,
  };

  if (selectedPackage.offerSlug) {
    payload.offerSlug = selectedPackage.offerSlug;
  } else if (selectedPackage.offerId) {
    payload.offerId = selectedPackage.offerId;
  } else {
    throw new Error("The selected SwiftData package has no offer identifier.");
  }

  // Do not automatically retry this purchase after a timeout.
  // A timeout may happen after SwiftData has accepted the order.
  const response = await axios.post(`${swiftBase}/orders`, payload, {
    headers: {
      "X-API-Key": process.env.SWIFT_API_KEY,
      "Content-Type": "application/json",
    },
    timeout: 20000,
  });

 

  const body = response.data;
  const data = body?.data ?? body;

  if (body?.success === false || data?.success === false) {
    throw new Error(
      data?.message || body?.message || "SwiftData rejected the order.",
    );
  }

   const normalized =
    normalizeSwiftDataResponse(response);
  
  console.info(
    "[EcoData App][SwiftData][PURCHASE_RESPONSE]",
    JSON.stringify({
      timeStamp: new Date().toISOString(),
      httpStatus: response.status,
      success: normalized.success,
      status: normalized.status,
      providerStatus: normalized.providerStatus,
      vendorReference: normalized.reference,
    }),
  );
  
 return {
  vendorReference: pickSwiftId(body),
  status: normalized.status,
  providerStatus: normalized.providerStatus,
};
}



// Sends all of a checkout's DataMart lines in one bulk request and saves each line's result
async function fulfillMobileDataMartBulk({ checkoutReference, entries }) {
  // entries: [{ lineNo, line }]
  const items = entries.map(({ lineNo, line }) => {
    const route = routeFor(line);
    if (route.vendor !== "datamart") throw new Error(`Line ${lineNo} is routed to ${route.vendor}, not DataMart.`);
    return { lineNo, network: line.network, packageName: route.packageName, recipient: line.phone, size: line.size };
  });

  await Promise.all(
    entries.map(({ lineNo }) =>
      updateMobileNeonOrder({ checkoutReference, lineNo, vendor: "datamart", status: "processing" })),
  );

  let results;
  try {
    results = await fulfillMobileDataMartBulk({ checkoutReference, items });
  } catch (error) {
    console.error("[EcoData][DataMart][BULK_ERROR]", checkoutReference, error.message);
    results = new Map(entries.map(({ lineNo }) => [lineNo, { outcome: "review", reason: error.message }]));
  }

  return Promise.all(
    entries.map(({ lineNo }) => {
      const r = results.get(lineNo) ?? { outcome: "review" };
      const status = r.outcome === "delivered" ? "delivered" : r.outcome === "failed" ? "failed" : r.outcome === "review" ? "review" : "processing";
      return updateMobileNeonOrder({ checkoutReference, lineNo, vendor: "datamart", vendorReference: r.vendorReference ?? null, status });
    }),
  );
}





//======================================
// PROVIDER FULFILLMENT
//======================================
async function fulfillMobileDataMartLine({
  checkoutReference,
  lineNo,
  line,
}) {
  const network = String(line?.network ?? "").trim();
  const recipient = String(line?.phone ?? "").trim();
  const rawSize = String(line?.size ?? "").trim();

  // Accept sizes such as 1, "1GB", or "1 GB".
  const size = Number(rawSize.replace(/\s*gb\s*$/i, ""));

  const paymentReference = `${checkoutReference}-${lineNo}`;

  const invalidFields = [];

 // Telecel and AirtelTigo have their own DataMart names: TELECEL and AT_PREMIUM.
  // For MTN packageName is null, and the existing MTN mapping is used as before.
  const route = routeFor(line);
  if (route.vendor !== "datamart") {
    throw new Error(`This line is routed to ${route.vendor}, not DataMart.`); // stops a misrouted order before anything is sent
  }
  const packageName = route.packageName;

  if (!network) invalidFields.push("network");
  if (!recipient) invalidFields.push("phone");
  if (!Number.isFinite(size) || size <= 0) {
    invalidFields.push("size");
  }
  if (!String(checkoutReference ?? "").trim()) {
    invalidFields.push("checkoutReference");
  }

  if (invalidFields.length > 0) {
    console.error(
      "[EcoData][DataMart][INVALID_ORDER_DETAILS]",
      JSON.stringify({
        checkoutReference: checkoutReference || null,
        lineNo,
        invalidFields,
        network: network || null,
        sizeReceived: rawSize || null,
        parsedSize: Number.isFinite(size) ? size : null,
        hasPhone: Boolean(recipient),
      }),
    );

    throw new Error(
      `Invalid DataMart order details: ${invalidFields.join(", ")}.`,
    );
  }

  // Mark the existing Neon record only after validating the input.
  await updateMobileNeonOrder({
    checkoutReference,
    lineNo,
    vendor: "datamart",
    status: "processing",
  });

  console.log("[EcoData][DataMart][ORDER_SUBMIT]", JSON.stringify({
    checkoutReference,
    lineNo,
    network,
    packageName,
    size,
  }));

  const providerOrder = await submitMobileDataMartOrder({
    network,
    packageName, // TELECEL & AT_PREMIUM, or null for MTN
    recipient,
    size,
    paymentReference,
  });

  const providerStatus = String(
    providerOrder?.orderStatus ?? "unknown",
  )
    .trim()
    .toLowerCase();

  const status = [
    "completed",
    "success",
    "successful",
    "delivered",
  ].includes(providerStatus)
    ? "delivered"
    : [
        "failed",
        "cancelled",
        "canceled",
        "rejected",
      ].includes(providerStatus)
      ? "failed"
      : "processing";

  const vendorReference =
    providerOrder?.providerOrderReference ||
    providerOrder?.transactionReference ||
    providerOrder?.purchaseId ||
    null;

  console.log("[EcoData][DataMart][ORDER_RESULT]", JSON.stringify({
    checkoutReference,
    lineNo,
    status,
    providerStatus,
    vendorReference,
  }));

  return updateMobileNeonOrder({
    checkoutReference,
    lineNo,
    vendor: "datamart",
    vendorReference,
    status,
  });
}




const SWIFT_DONE = ["processed", "completed", "delivered", "success", "successful"];
const SWIFT_FAILED = ["failed", "cancelled", "canceled", "rejected", "refunded"];


async function fulfillMobileSwiftDataLine({ checkoutReference, lineNo, line }) {
  const recipient = String(line?.phone ?? "").trim();
  const size = Number(String(line?.size ?? "").trim().replace(/\s*gb\s*$/i, ""));
  const reference = `${checkoutReference}-${lineNo}`; // SwiftData treats the same reference as the same order

  const route = routeFor(line);
  if (route.vendor !== "swiftdata") throw new Error(`This line is routed to ${route.vendor}, not SwiftData.`);

  // Telecel and AirtelTigo: the name from the routing file. MTN: its own offer.
  const offerSlug = swiftOfferFor(route);
  if (!offerSlug) throw new Error(`No packageName for ${line?.network} ${line?.package}.`);

  const invalid = [];
  if (!recipient) invalid.push("phone");
  if (!Number.isFinite(size) || size <= 0) invalid.push("size");
  if (!String(checkoutReference ?? "").trim()) invalid.push("checkoutReference");
  if (invalid.length) throw new Error(`Invalid SwiftData order details: ${invalid.join(", ")}.`);
  if (!swiftConfigured()) throw new Error("SwiftData is not configured.");

  await updateMobileNeonOrder({ checkoutReference, lineNo, vendor: "swiftdata", status: "processing" });

  const body = { msisdn: recipient, data: `${size}GB`, offerSlug, reference };
  console.log(
    "[EcoData][SwiftData][REQUEST]",
    JSON.stringify({ reference, appNetwork: line.network, delivery: route.delivery, offerSlug, data: body.data }),
  );

  // The reference makes a repeat safe, so one retry is allowed for timeouts and server errors
  let json = null;
  let httpStatus = 0;
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const res = await fetch(`${SWIFT_BASE}/v2/orders`, {
        method: "POST",
        headers: swiftHeaders(),
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(30_000),
      });
      httpStatus = res.status;
      json = await res.json().catch(() => null);
      const retryable = res.status >= 500 || res.status === 408 || res.status === 499 || !json;
      if (!retryable) break;
    } catch {
      json = null;
    }
    if (attempt === 1) await new Promise((r) => setTimeout(r, 2000));
  }

  if (!json) throw new Error(`SwiftData did not answer (HTTP ${httpStatus || "none"}).`); // goes to review; replaying is safe
  if (json.success !== true) {
    const message = json?.error?.message ?? `HTTP ${httpStatus}`;
    console.error("[EcoData][SwiftData][REFUSED]", JSON.stringify({ reference, offerSlug, code: json?.error?.code, message }));
    throw new Error(`SwiftData refused the order: ${message}`);
  }

  const order = Array.isArray(json.data?.orders) ? json.data.orders[0] : json.data;
  const providerStatus = String(order?.status ?? "pending").trim().toLowerCase();
  const status = SWIFT_DONE.includes(providerStatus) ? "delivered" : SWIFT_FAILED.includes(providerStatus) ? "failed" : "processing";

  console.log("[EcoData][SwiftData][RESULT]", JSON.stringify({ reference, providerStatus, publicId: order?.publicId ?? null }));

  return updateMobileNeonOrder({
    checkoutReference,
    lineNo,
    vendor: "swiftdata",
    vendorReference: order?.publicId ? String(order.publicId) : null, // SwiftData's own id: what the status check uses
    status,
  });
}

/**
 * Update an existing mobile order using its checkout reference
 * and line number. Never creates a second order row.
 */

// ========================================
// NORMALIZE PROVIDER RAW STATUS
//=========================================
function normalizeMobileProviderStatus(rawStatus) {
  return canonicalStatus(rawStatus, "processing");
}

// ========================================
// MOBILE RECONCILE
//=========================================
async function reconcileMobileSwiftDataOrder(order) {
  const vendorReference = String(order.vendor_ref ?? "").trim();

  if (!vendorReference) {
    return {
      lineNo: order.line_no,
      status: "review",
      message: "No saved SwiftData reference; manual investigation required.",
    };
  }

  // Status lookup only. This does not purchase or resubmit anything.
  const response = await fetchSwiftDataBulkStatus([vendorReference]);

  if (response?.success === false) {
    throw new Error(response.message || "SwiftData status lookup failed.");
  }

  const result = response?.data ?? response;
  const providerOrders = result?.orders ?? [];

  // Do not treat "missing" as failed: it may be an identifier mismatch.
  const providerOrder = providerOrders.find((item) => {
    const identifiers = [
      item?.orderReference,
      item?.reference,
      item?.orderId,
      item?.id,
    ]
      .filter(Boolean)
      .map(String);

    return identifiers.includes(vendorReference);
  });

  if (!providerOrder) {
    return {
      lineNo: order.line_no,
      status: "review",
      message:
        "SwiftData did not return a matching order; no resubmission made.",
    };
  }

  const nextStatus = normalizeMobileProviderStatus(
    providerOrder.status ??
      providerOrder.orderStatus ??
      providerOrder.order_status,
  );

  const saved = await updateMobileNeonOrder({
    checkoutReference: order.checkout_ref,
    lineNo: order.line_no,
    vendor: "swiftdata",
    vendorReference,
    status: nextStatus,
  });

  return {
    lineNo: saved.line_no,
    vendor: saved.vendor,
    vendorReference: saved.vendor_ref,
    status: saved.status,
  };
}

// ========================================
// ADMIN RECONCILE
//=========================================
app.post(
  "/api/admin/mobile-orders/reconcile",
  requiredAdmin,
  async (req, res) => {
    try {
      const limit = Math.min(
        Math.max(Number.parseInt(req.body?.limit, 10) || 50, 1),
        200,
      );

      const orders = await sql`
        SELECT
          id,
          checkout_ref,
          line_no,
          vendor,
          vendor_ref,
          status
        FROM orders
        WHERE checkout_ref LIKE 'ECM%'
          AND vendor = 'swiftdata'
          AND status IN ('review', 'processing', 'pending', 'unknown')
          AND vendor_ref IS NOT NULL
        ORDER BY created_at ASC
        LIMIT ${limit}
      `;

      const results = [];

      for (const order of orders) {
        try {
          const result = await reconcileMobileSwiftDataOrder(order);
          results.push({
            checkoutReference: order.checkout_ref,
            ...result,
          });
        } catch (error) {
          console.error(
            "Mobile SwiftData reconciliation failed:",
            order.checkout_ref,
            order.line_no,
            error.message,
          );

          results.push({
            checkoutReference: order.checkout_ref,
            lineNo: order.line_no,
            status: "review",
            message: "Status lookup failed; order was not resubmitted.",
          });
        }
      }

      return res.json({
        success: true,
        checked: results.length,
        results,
      });
    } catch (error) {
      console.error("Mobile reconciliation endpoint error:", error);

      return res.status(500).json({
        success: false,
        message: "Unable to reconcile mobile orders.",
      });
    }
  },
);







// ========================================
// MOBILE ORDERS: the signed-in user's own orders
//=========================================
let lastSync = 0;
let lastSyncRun = Promise.resolve();
const syncSoonThrottled = () => {
  if (Date.now() - lastSync > 20000) {
    lastSync = Date.now();
    lastSyncRun = syncSoon();
  }
  return lastSyncRun;
};



app.get("/api/mobile/orders", async (req, res) => {
  try {
    const { userId } = getAuth(req);
    if (!userId) {
      return res.status(401).json({ success: false, message: "Please sign in to continue." });
    }

    await syncSoonThrottled(); // asks the vendors about open orders, at most once every 20 seconds

    const [rows, ta] = await Promise.all([
      sql`
        SELECT * FROM orders
        WHERE clerk_user_id = ${userId}
          AND hidden_at IS NULL
        ORDER BY created_at DESC
        LIMIT 200`,
      memo("turnarounds", 60_000, () => turnarounds()), // the same for everyone, so one query a minute
    ]);

    return res.json({ success: true, orders: rows.map((r) => toTracked(r, ta, false)) });
  } catch (error) {
    console.error("[EcoData mobile orders]", error.message);
    return res.status(500).json({ success: false, message: "Unable to load your orders right now." });
  }
});

// ========================================
// MOBILE LIVE FEED: public, phone numbers masked on the server
//=========================================
app.get("/api/mobile/orders/live", async (req, res) => {
  try {
    await syncSoonThrottled(); // CHANGED: shared with /api/mobile/orders, at most once every 5 seconds

    // CHANGED: the same for everyone, so everyone shares one set of queries for 15 seconds
    const payload = await memo("orders:live", 20_000, async () => {
      const [rows, counts, ta] = await Promise.all([
        // The latest 3 open orders for each delivery option
        sql`
          SELECT * FROM (
            SELECT o.*, ROW_NUMBER() OVER (PARTITION BY o.package ORDER BY o.created_at DESC) AS rn
            FROM orders o
            WHERE o.status = 'processing'
              AND o.package IN ('normal', 'express', 'verified')
              AND o.created_at > NOW() - INTERVAL '3 days'
          ) t
          WHERE t.rn <= 3
          ORDER BY t.created_at DESC`,
        // The true number open for each option
        sql`
          SELECT package, COUNT(*)::int AS n
          FROM orders
          WHERE status = 'processing'
            AND package IN ('normal', 'express', 'verified')
            AND created_at > NOW() - INTERVAL '3 days'
          GROUP BY package`,
        memo("turnarounds", 60_000, () => turnarounds()), // CHANGED: shared with /api/mobile/orders
      ]);

      const open = Object.fromEntries(counts.map((c) => [c.package, c.n]));

      return {
        success: true,
        orders: rows.map((r) => toTracked(r, ta, true)), // phone numbers stay masked
        stats: ["normal", "express", "verified"].map((option) => ({
          option,
          avgMin: Math.max(Math.round(ta[option] / 60000), 1),
          lastMs: Math.round(ta[option]), // the latest delivered order's real time
          active: open[option] ?? 0,
        })),
        updatedAt: Date.now(),
      };
    });

    return res.json(payload);
  } catch (error) {
    console.error("[EcoData mobile live feed]", error.message);
    return res.status(500).json({ success: false, message: "Unable to load live orders right now." });
  }
});



// ========================================
// MOBILE STATS: this user's totals and monthly spending
//=========================================
app.get("/api/mobile/stats", async (req, res) => {
  try {
    const { userId } = getAuth(req);
    if (!userId) {
      return res.status(401).json({ success: false, message: "Please sign in to continue." });
    }

    const [totalRows, monthRows] = await Promise.all([
      sql`
        SELECT COUNT(*)::int AS orders,
               COALESCE(SUM(NULLIF(regexp_replace(size, '[^0-9.]', '', 'g'), '')::numeric), 0) AS gb,
               COALESCE(SUM(COALESCE(amount, price)), 0) AS spent
        FROM orders
        WHERE clerk_user_id = ${userId}
          AND status NOT IN ('failed', 'refunded')`,
      sql`
        SELECT to_char(m, 'Mon') AS month,
               COALESCE(SUM(COALESCE(o.amount, o.price)), 0) AS amount
        FROM generate_series(
               date_trunc('month', NOW()) - INTERVAL '5 months',
               date_trunc('month', NOW()),
               INTERVAL '1 month') AS m
        LEFT JOIN orders o
          ON o.clerk_user_id = ${userId}
         AND o.status NOT IN ('failed', 'refunded')
         AND date_trunc('month', o.created_at) = m
        GROUP BY m
        ORDER BY m`,
    ]);

    const t = totalRows[0] || {};
    return res.json({
      success: true,
      totals: {
        orders: Number(t.orders || 0),
        dataGb: Number(t.gb || 0),
        spent: Number(t.spent || 0),
        vouchers: 0, // vouchers are not saved to the database yet
      },
      months: monthRows.map((r) => ({ month: r.month, amount: Number(r.amount) })),
    });
  } catch (error) {
    console.error("[EcoData mobile stats]", error.message);
    return res.status(500).json({ success: false, message: "Unable to load your stats right now." });
  }
});




// ================================
// AUTO RECONCILIATION ON SIGN-IN
//=================================
app.post("/api/mobile/checkout/reconcile", async (req, res) => {
  try {
    const { userId } = getAuth(req);

    if (!userId) {
      return res.status(401).json({
        success: false,
        message: "Please sign in to continue.",
      });
    }

    const rows = await sql`
      SELECT reference, amount
      FROM public.checkouts
      WHERE clerk_user_id = ${userId}
        AND status = 'pending'
        AND kind = 'data'
        AND created_at > NOW() - INTERVAL '24 hours'
      ORDER BY created_at DESC
      LIMIT 5
    `;

    const results = [];

  for (const row of rows) {
      try {
        const tx = await verifyMobilePayment(row.reference);
        if (paymentMatches(row, tx)) {
          const r = await fulfillMobileCheckout(row.reference, userId, Math.round(Number(tx.amount)));
          results.push({ reference: row.reference, status: r.status });
        }
      } catch (e) {
        console.error("[mobile reconcile]", row.reference, e.message);
      }
    }

    return res.json({
      success: true,
      checked: rows.length,
      results,
    });
  } catch (error) {
    console.error("Mobile reconcile failed:", error.message);

    return res.status(500).json({
      success: false,
      message: "Unable to reconcile right now.",
    });
  }
});



// React frontend fallback
app.use((req, res, next) => {
  // Never send the website HTML for API requests.
  if (req.path === "/api" || req.path.startsWith("/api/")) {
    return res.status(404).json({
      success: false,
      message: "API endpoint not found",
    });
  }

  // Let Express handle non-page requests normally.
  if (req.method !== "GET" && req.method !== "HEAD") {
    return next();
  }

  res.sendFile(
    path.join(__dirname, "react-dist", "index.html"),
    (err) => {
      if (err) next(err);
    },
  );
});

// Start server
const PORT = process.env.PORT || 3000;

app.listen(PORT, () => {
  console.log(`✅ Server running on port ${PORT}`);
});
// ENDS//
