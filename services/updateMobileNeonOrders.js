import sql from "../backend/db.js";
import { canonicalStatus } from "../backend/mobileSwiftOrders.js";

// ========================================
// UPDATE DATABASE ORDER (REF)
// Protect manually overridden order statuses
// ========================================
export async function updateMobileNeonOrder({
  checkoutReference,
  lineNo,
  vendor,
  vendorReference = null,
  status,
}) {
  const raw = String(status ?? "")
    .trim()
    .toLowerCase();
  if (!raw) throw new Error("Invalid mobile order status: empty");

  // One vocabulary in the orders table: pending, queued, on-hold, verifying, unknown... all mean processing;
  // completed and processed mean delivered. The vendor's own word is kept in provider_status.
  const saved = canonicalStatus(raw, "processing");

  // The vendor's own order id goes where the status check looks for it
  const ref = vendorReference ? String(vendorReference) : null;
  const orderId =
    vendor === "swiftdata" && ref && !/^(ECM|ref_)/.test(ref) ? ref : null; // not our own reference
  const providerRef = vendor === "datamart" && ref ? ref : null;

  const rows = await sql`
    UPDATE public.orders
    SET
      vendor = ${vendor},
      vendor_ref = COALESCE(${ref}, vendor_ref),
      order_id = COALESCE(${orderId}, order_id),
      provider_ref = COALESCE(${providerRef}, provider_ref),

      status = CASE
        WHEN status_manually_overridden = TRUE
          THEN status
        ELSE ${saved}
      END,

      provider_status = CASE
        WHEN status_manually_overridden = TRUE
          THEN provider_status
        ELSE ${raw}
      END,

      delivered_at = CASE
        WHEN status_manually_overridden = TRUE
          THEN delivered_at
        WHEN ${saved} = 'delivered'
          THEN COALESCE(delivered_at, NOW())
        ELSE delivered_at
      END,

      updated_at = NOW()

    WHERE checkout_ref = ${checkoutReference}
      AND line_no = ${lineNo}

    RETURNING
      id,
      checkout_ref,
      line_no,
      vendor,
      vendor_ref,
      order_id,
      status,
      provider_status,
      status_manually_overridden,
      delivered_at
  `;

  if (!rows.length) {
    throw new Error(
      `Mobile order not found for checkout ${checkoutReference}, line ${lineNo}.`,
    );
  }

  return rows[0];
}
