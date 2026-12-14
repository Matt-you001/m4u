import assert from "node:assert/strict";
import { test } from "node:test";
import { pool } from "../db.js";
import { reserveCredits } from "../lib/credits.js";
import { getRevenueCatActiveEntitlements } from "../lib/revenueCat.js";
import {
  getVerifiedSubscription,
  refreshSubscriptionFromRevenueCatServer,
} from "../lib/subscriptionSync.js";

const basic = process.env.REVENUECAT_BASIC_ENTITLEMENT_ID || "entl48c716552a";
const premium = process.env.REVENUECAT_PREMIUM_ENTITLEMENT_ID || "entl459591f140";
const now = Date.now();
const tomorrow = now + 86_400_000;

test("an expired entitlement falls back to Free", () => {
  assert.deepEqual(
    getVerifiedSubscription([{ identifier: basic, expiresAt: now }], now),
    { plan: "free", expiresAt: null }
  );
});

test("Basic expiry cannot extend Premium access", () => {
  const entitlements = [
    { identifier: basic, expiresAt: tomorrow + 86_400_000 },
    { identifier: premium, expiresAt: tomorrow },
  ];
  assert.deepEqual(getVerifiedSubscription(entitlements, now), {
    plan: "premium",
    expiresAt: new Date(tomorrow).toISOString(),
  });
  assert.equal(getVerifiedSubscription(entitlements, tomorrow).plan, "basic");
});

test("unknown mappings and missing paid expiry require investigation", () => {
  assert.throws(
    () => getVerifiedSubscription([{ identifier: "unmapped", expiresAt: tomorrow }], now),
    /without a configured plan mapping/
  );
  assert.throws(
    () => getVerifiedSubscription([{ identifier: premium, expiresAt: null }], now),
    /without a subscription expiry/
  );
});

test("server reconciliation and credit reservations", async (t) => {
  const previousSettings = {
    REVENUECAT_PROJECT_ID: process.env.REVENUECAT_PROJECT_ID,
    REVENUECAT_SECRET_API_KEY: process.env.REVENUECAT_SECRET_API_KEY,
  };
  process.env.REVENUECAT_PROJECT_ID = "proj_test";
  process.env.REVENUECAT_SECRET_API_KEY = "test-only";
  t.after(() => {
    for (const [key, value] of Object.entries(previousSettings)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  await t.test("a fresh cache does not skip verification past the paid expiry", async (t) => {
    const query = t.mock.method(pool, "query", async (sql) => {
      if (sql.includes("UPDATE users")) return { rowCount: 1 };
      return { rows: [{
        plan: "premium",
        subscription_expires_at: new Date(now - 1),
        subscription_server_verified_at: new Date(),
        last_synced: "2026-01-01 00:00:00+00",
      }] };
    });
    t.mock.method(globalThis, "fetch", async () => Response.json({ items: [] }));

    assert.equal(await refreshSubscriptionFromRevenueCatServer(42), "free");
    assert.deepEqual(query.mock.calls[1].arguments[1], [
      "free", 5, null, 42, "2026-01-01 00:00:00+00",
    ]);
  });

  await t.test("a malformed response or missing customer is not confirmed expiry", async (t) => {
    const fetch = t.mock.method(globalThis, "fetch", async () => Response.json({}));
    await assert.rejects(getRevenueCatActiveEntitlements(42), /incomplete entitlement list/);
    fetch.mock.mockImplementation(async () => new Response(null, { status: 404 }));
    await assert.rejects(getRevenueCatActiveEntitlements(42), /failed \(404\)/);
  });

  await t.test("verification failure does not spend or refill an unverified paid balance", async (t) => {
    const user = { plan: "premium", credits: 80, extra_credits: 0, subscription_expires_at: null };
    const query = t.mock.method(pool, "query", async () => ({ rows: [user] }));
    t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 503 }));
    const client = {
      query: async () => ({ rows: [user] }),
      release() {},
    };
    const transaction = t.mock.method(client, "query");
    t.mock.method(pool, "connect", async () => client);
    t.mock.method(console, "error", () => {});

    assert.deepEqual(await reserveCredits(42, 1), { status: "verification_pending" });
    assert.match(query.mock.calls[1].arguments[0], /plan = 'free' OR subscription_expires_at > NOW\(\)/);
    assert.equal(transaction.mock.calls.length, 3);
    assert.equal(transaction.mock.calls[2].arguments[0], "ROLLBACK");
  });
});
