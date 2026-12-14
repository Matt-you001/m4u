const REVENUECAT_API_BASE_URL = "https://api.revenuecat.com/v2";

export function isRevenueCatServerVerificationConfigured() {
  return Boolean(
    process.env.REVENUECAT_SECRET_API_KEY &&
      process.env.REVENUECAT_PROJECT_ID
  );
}

export async function getRevenueCatActiveEntitlements(customerId) {
  if (!isRevenueCatServerVerificationConfigured()) {
    return null;
  }

  const projectId = encodeURIComponent(process.env.REVENUECAT_PROJECT_ID);
  const encodedCustomerId = encodeURIComponent(String(customerId));
  const response = await fetch(
    `${REVENUECAT_API_BASE_URL}/projects/${projectId}/customers/${encodedCustomerId}/active_entitlements?limit=100`,
    {
      signal: AbortSignal.timeout(5000),
      headers: {
        Authorization: `Bearer ${process.env.REVENUECAT_SECRET_API_KEY}`,
        Accept: "application/json",
      },
    }
  );

  // A missing customer or project is different from a verified empty list.
  if (!response.ok) {
    throw new Error(
      `RevenueCat active-entitlements request failed (${response.status})`
    );
  }

  const payload = await response.json();
  if (!Array.isArray(payload?.items) || payload.next_page) {
    throw new Error("RevenueCat returned an incomplete entitlement list");
  }

  return payload.items.map((item) => {
    const identifier = String(item?.entitlement_id || "").trim();
    const expiresAt = item?.expires_at;
    if (!identifier || (expiresAt !== null && (
      !Number.isSafeInteger(expiresAt) || expiresAt <= 0 || expiresAt > 8.64e15
    ))) {
      throw new Error("RevenueCat returned an invalid entitlement");
    }

    return { identifier, expiresAt };
  });
}
