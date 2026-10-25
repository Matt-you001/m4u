import { pool } from "../db.js";
import { PLAN_CREDITS } from "./planCredits.js";
import {
  getRevenueCatActiveEntitlements,
  isRevenueCatServerVerificationConfigured,
} from "./revenueCat.js";

const VERIFICATION_TTL_MS = 5 * 60 * 1000;

function getPlanFromRevenueCatSnapshot(entitlementIds = [], productIds = []) {
  const basicEntitlementId = String(
    process.env.REVENUECAT_BASIC_ENTITLEMENT_ID || "entl48c716552a"
  ).trim().toLowerCase();
  const premiumEntitlementId = String(
    process.env.REVENUECAT_PREMIUM_ENTITLEMENT_ID || "entl459591f140"
  ).trim().toLowerCase();
  const normalizedEntitlements = entitlementIds
    .map((item) => String(item || "").trim().toLowerCase())
    .filter(Boolean);
  const normalizedProducts = productIds
    .map((item) => String(item || "").trim().toLowerCase())
    .filter(Boolean);

  if (
    normalizedProducts.some((item) => item.includes("premium")) ||
    normalizedEntitlements.some(
      (item) =>
        item === "premium" ||
        item === "m4u premium" ||
        item === premiumEntitlementId
    )
  ) {
    return "premium";
  }

  if (
    normalizedProducts.some((item) => item.includes("basic")) ||
    normalizedEntitlements.some(
      (item) =>
        item === "basic" ||
        item === "m4u basic" ||
        item === basicEntitlementId
    )
  ) {
    return "basic";
  }

  return "free";
}

export function normalizeRevenueCatEntitlements(entitlements = []) {
  const now = Date.now();

  return entitlements
    .map((entitlement) => {
      const expirationMs = entitlement?.expirationDate
        ? Date.parse(entitlement.expirationDate)
        : null;

      return {
        identifier: String(entitlement?.identifier || "").trim(),
        productIdentifier: String(
          entitlement?.productIdentifier || ""
        ).trim(),
        isActive: entitlement?.isActive === true,
        isSandbox: entitlement?.isSandbox === true,
        expirationMs:
          Number.isFinite(expirationMs) && expirationMs > 0
            ? expirationMs
            : null,
      };
    })
    .filter(
      (entitlement) =>
        entitlement.identifier &&
        entitlement.isActive &&
        (entitlement.expirationMs === null || entitlement.expirationMs > now)
    );
}

function getSubscriptionMetadata(entitlements = []) {
  const expirationTimes = entitlements
    .map((entitlement) => entitlement.expirationMs)
    .filter((value) => Number.isFinite(value));
  const latestExpirationMs = expirationTimes.length
    ? Math.max(...expirationTimes)
    : null;

  return {
    expiresAt: latestExpirationMs
      ? new Date(latestExpirationMs).toISOString()
      : null,
    environment: entitlements.some((entitlement) => entitlement.isSandbox)
      ? "SANDBOX"
      : entitlements.length
        ? "PRODUCTION"
        : null,
    productId:
      entitlements.find((entitlement) =>
        entitlement.productIdentifier.toLowerCase().includes("premium")
      )?.productIdentifier ||
      entitlements[0]?.productIdentifier ||
      null,
  };
}

export async function persistSubscriptionSnapshot(
  userId,
  {
    activeEntitlements = [],
    entitlementIds = [],
    productIds = [],
    hasDetailedEntitlements = false,
    serverVerified = false,
  } = {}
) {
  const effectiveEntitlementIds = hasDetailedEntitlements
    ? activeEntitlements.map((entitlement) => entitlement.identifier)
    : entitlementIds;
  const effectiveProductIds = hasDetailedEntitlements
    ? activeEntitlements.map((entitlement) => entitlement.productIdentifier)
    : productIds;
  const syncedPlan = getPlanFromRevenueCatSnapshot(
    effectiveEntitlementIds,
    effectiveProductIds
  );
  const subscriptionMetadata = hasDetailedEntitlements
    ? getSubscriptionMetadata(activeEntitlements)
    : { expiresAt: null, environment: null, productId: null };

  await pool.query(
    `
    UPDATE users
    SET
      plan = $1,
      credits = CASE
        WHEN plan = $1 THEN credits
        ELSE $2
      END,
      extra_credits = CASE
        WHEN plan = $1 THEN extra_credits
        ELSE 0
      END,
      last_credit_reset = CASE
        WHEN plan = $1 THEN last_credit_reset
        ELSE NOW()
      END,
      subscription_expires_at = CASE
        WHEN $7 THEN $3
        ELSE subscription_expires_at
      END,
      subscription_environment = CASE
        WHEN $7 THEN $4
        ELSE subscription_environment
      END,
      subscription_product_id = CASE
        WHEN $7 THEN $5
        ELSE subscription_product_id
      END,
      subscription_last_synced_at = NOW(),
      subscription_server_verified_at = CASE
        WHEN $8 THEN NOW()
        ELSE subscription_server_verified_at
      END
    WHERE id = $6
    `,
    [
      syncedPlan,
      PLAN_CREDITS[syncedPlan],
      subscriptionMetadata.expiresAt,
      subscriptionMetadata.environment,
      subscriptionMetadata.productId,
      userId,
      hasDetailedEntitlements,
      serverVerified,
    ]
  );

  return syncedPlan;
}

export async function refreshSubscriptionFromRevenueCatServer(
  userId,
  { force = false, onlyIfPaid = false } = {}
) {
  if (!isRevenueCatServerVerificationConfigured()) {
    return null;
  }

  const verificationStatus = await pool.query(
    `
    SELECT plan, subscription_server_verified_at
    FROM users
    WHERE id = $1
    `,
    [userId]
  );
  const user = verificationStatus.rows[0];

  if (!user) {
    return null;
  }

  if (onlyIfPaid && !["basic", "premium"].includes(user.plan)) {
    return null;
  }

  const lastVerifiedAt = user.subscription_server_verified_at;
  if (
    !force &&
    lastVerifiedAt &&
    Date.now() - new Date(lastVerifiedAt).getTime() < VERIFICATION_TTL_MS
  ) {
    return null;
  }

  const serverEntitlements = await getRevenueCatActiveEntitlements(userId);
  const activeEntitlements = normalizeRevenueCatEntitlements(
    serverEntitlements || []
  );

  return persistSubscriptionSnapshot(userId, {
    activeEntitlements,
    hasDetailedEntitlements: true,
    serverVerified: true,
  });
}

export async function refreshStalePaidSubscriptionsFromRevenueCat(
  { limit = 100 } = {}
) {
  if (!isRevenueCatServerVerificationConfigured()) {
    return { checked: 0, failed: 0, skipped: true };
  }

  const safeLimit = Math.max(1, Math.min(Number(limit) || 100, 400));
  const { rows } = await pool.query(
    `
    SELECT id
    FROM users
    WHERE plan IN ('basic', 'premium')
      AND (
        subscription_expires_at IS NULL
        OR subscription_server_verified_at IS NULL
        OR subscription_server_verified_at <= NOW() - INTERVAL '6 hours'
      )
    ORDER BY subscription_server_verified_at ASC NULLS FIRST
    LIMIT $1
    `,
    [safeLimit]
  );

  let checked = 0;
  let failed = 0;

  for (const row of rows) {
    try {
      await refreshSubscriptionFromRevenueCatServer(row.id, { force: true });
      checked += 1;
    } catch (error) {
      failed += 1;
      console.error(
        `RevenueCat scheduled verification failed for user ${row.id}:`,
        error
      );
    }
  }

  return { checked, failed, skipped: false };
}
