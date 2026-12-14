import { pool } from "../db.js";
import { PLAN_CREDITS } from "./planCredits.js";
import {
  getRevenueCatActiveEntitlements,
  isRevenueCatServerVerificationConfigured,
} from "./revenueCat.js";

const VERIFICATION_TTL_MS = 5 * 60 * 1000;
const MAINTENANCE_BATCH_SIZE = 100;
let lastMaintenanceUserId = 0;

export function getVerifiedSubscription(entitlements, now = Date.now()) {
  const premiumId = process.env.REVENUECAT_PREMIUM_ENTITLEMENT_ID || "entl459591f140";
  const basicId = process.env.REVENUECAT_BASIC_ENTITLEMENT_ID || "entl48c716552a";
  const plansById = new Map([
    [basicId.trim().toLowerCase(), "basic"],
    [premiumId.trim().toLowerCase(), "premium"],
  ]);
  const active = entitlements.filter(({ expiresAt }) => expiresAt === null || expiresAt > now);
  const recognized = active
    .map(({ identifier, expiresAt }) => ({
      plan: plansById.get(identifier.toLowerCase()),
      expiresAt,
    }))
    .filter(({ plan }) => plan);

  if (active.length && !recognized.length) {
    throw new Error("RevenueCat returned active entitlements without a configured plan mapping");
  }

  const plan = recognized.some((entry) => entry.plan === "premium")
    ? "premium"
    : recognized.length ? "basic" : "free";
  if (plan === "free") return { plan, expiresAt: null };

  const expirations = recognized
    .filter((entry) => entry.plan === plan && entry.expiresAt !== null)
    .map((entry) => entry.expiresAt);
  if (!expirations.length) {
    throw new Error("RevenueCat returned a paid entitlement without a subscription expiry");
  }
  return { plan, expiresAt: new Date(Math.max(...expirations)).toISOString() };
}

export async function refreshSubscriptionFromRevenueCatServer(
  userId,
  { force = false, onlyIfPaid = false } = {}
) {
  if (!isRevenueCatServerVerificationConfigured()) return null;

  const { rows } = await pool.query(
    `SELECT plan, subscription_expires_at, subscription_server_verified_at,
            subscription_last_synced_at::text AS last_synced
     FROM users WHERE id = $1`,
    [userId]
  );
  const user = rows[0];
  if (!user || (onlyIfPaid && user.plan === "free" && !user.subscription_expires_at)) {
    return null;
  }

  const now = Date.now();
  const expiry = user.subscription_expires_at?.getTime();
  const verifiedAt = user.subscription_server_verified_at?.getTime();
  const needsExpiryCheck = user.plan !== "free" && !(expiry > now);
  if (!force && !needsExpiryCheck && now - verifiedAt < VERIFICATION_TTL_MS) {
    return null;
  }

  const entitlements = await getRevenueCatActiveEntitlements(userId);
  const { plan, expiresAt } = getVerifiedSubscription(entitlements);
  const applied = await pool.query(
    `UPDATE users SET
       credits = CASE WHEN plan = $1::varchar THEN credits ELSE $2 END,
       extra_credits = CASE WHEN plan = $1::varchar THEN extra_credits ELSE 0 END,
       last_credit_reset = CASE WHEN plan = $1::varchar THEN last_credit_reset ELSE NOW() END,
       plan = $1::varchar,
       subscription_expires_at = $3,
       subscription_environment = CASE WHEN plan = $1::varchar THEN subscription_environment END,
       subscription_product_id = CASE WHEN plan = $1::varchar THEN subscription_product_id END,
       subscription_last_synced_at = NOW(),
       subscription_server_verified_at = NOW()
     WHERE id = $4 AND subscription_last_synced_at IS NOT DISTINCT FROM $5::timestamptz`,
    [plan, PLAN_CREDITS[plan], expiresAt, userId, user.last_synced]
  );
  return applied.rowCount > 0 ? plan : null;
}

export async function refreshStalePaidSubscriptionsFromRevenueCat() {
  if (!isRevenueCatServerVerificationConfigured()) {
    return { checked: 0, failed: 0 };
  }

  const { rows } = await pool.query(
    `SELECT id FROM users
     WHERE id > $1 AND plan IN ('basic', 'premium')
       AND (subscription_expires_at <= NOW()
         OR subscription_server_verified_at IS NULL
         OR subscription_server_verified_at <= NOW() - INTERVAL '6 hours')
     ORDER BY id
     LIMIT $2`,
    [lastMaintenanceUserId, MAINTENANCE_BATCH_SIZE]
  );
  lastMaintenanceUserId = rows.length === MAINTENANCE_BATCH_SIZE ? rows.at(-1).id : 0;

  let checked = 0;
  let failed = 0;
  for (const { id } of rows) {
    try {
      await refreshSubscriptionFromRevenueCatServer(id, { force: true });
      checked += 1;
    } catch (error) {
      failed += 1;
      console.error(`RevenueCat scheduled verification failed for user ${id}:`, error.message);
    }
  }
  return { checked, failed };
}
