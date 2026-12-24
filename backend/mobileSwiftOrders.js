// One vocabulary for every order: processing, delivered, failed, review (and refunded, left as it is)
const DELIVERED = new Set([
  "delivered",
  "completed",
  "complete",
  "processed",
  "success",
  "successful",
  "fulfilled",
  "done",
]);
const FAILED = new Set([
  "failed",
  "fail",
  "cancelled",
  "canceled",
  "rejected",
  "error",
  "declined",
  "expired",
]);
const PROCESSING = new Set([
  "processing",
  "pending",
  "queued",
  "created",
  "accepted",
  "submitted",
  "in_progress",
  "in-progress",
  "retrying",
  "new",
  "initiated",
]);
const KEEP = new Set(["review", "refunded"]);

// Words it does not know come back as `fallback`
export function canonicalStatus(raw, fallback = "processing") {
  const s = String(raw ?? "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, "_");
  if (DELIVERED.has(s)) return "delivered";
  if (FAILED.has(s)) return "failed";
  if (PROCESSING.has(s)) return "processing";
  if (KEEP.has(s)) return s;
  return fallback;
}
