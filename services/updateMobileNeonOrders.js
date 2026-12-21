import sql from "../backend/db.js";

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
  const allowedStatuses = [
    "processing",
    "processed",
    "completed",
    "on-hold",
    "verifying",
    "waiting",
    "queued",
    "pending",
    "unknown",
    "delivered",
    "failed",
    "refunded",
    "review",
  ];

  if (!allowedStatuses.includes(status)) {
    throw new Error(`Invalid mobile order status: ${status}`);
  }

  const rows = await sql`
    UPDATE public.orders
    SET
      vendor = ${vendor},
      vendor_ref = COALESCE(${vendorReference}, vendor_ref),

      status = CASE
        WHEN status_manually_overridden = TRUE
          THEN status
        ELSE ${status}
      END,

      provider_status = CASE
        WHEN status_manually_overridden = TRUE
          THEN provider_status
        ELSE ${status}
      END,

      delivered_at = CASE
        WHEN status_manually_overridden = TRUE
          THEN delivered_at
        WHEN ${status} = 'delivered'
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