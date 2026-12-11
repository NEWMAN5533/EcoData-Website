import { getAuth, clerkClient } from "@clerk/express";;

const ADMIN_EMAILS = new Set(
  (process.env.ADMIN_EMAILS || "")
    .split(",")
    .map((email) => email.trim().toLowerCase())
    .filter(Boolean)
);

export async function requireAdminEmail(req, res, next) {
  try {
  const { userId } = getAuth(req);

  if (!userId) {
    return res.status(401).json({
      success: false,
      message: "Authorization required."
    });
  }

  if (ADMIN_EMAILS.size === 0) {
    console.error("ADMIN_EMAIL IS MISSING or empty.");
    return res.status(401).json({
      success: false,
      message: "Admin Authorization is not configured.",
    });
  }

  const client = await clerkClient();
  const user = await client.users.getUser(userId);

  const verifiedEmails = (user.verification?.status === "verified").map((entry) => entry.emailAddress.toLowerCase());

  const isAdmin = verifiedEmails.some((email) => ADMIN_EMAILS.has(email));

  if (!isAdmin) {
    return res.status(403).json({
      success: false,
      message: "Admin access denied.",
    });
  }

  return next();
    
  } catch (error) {
    console.error("Admin email authorization failed.", error);
    return res.status(500).json({
      success: false,
      message: "Unable to verify admin access.",
    });
  }
} 