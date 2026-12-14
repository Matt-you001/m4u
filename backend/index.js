import bcrypt from "bcrypt";
import cors from "cors";
import crypto from "crypto";
import express from "express";
import jwt from "jsonwebtoken";
import { ensureAuthSchema, pool } from "./db.js";
import {
  sendFeedbackEmail,
  sendPasswordResetCodeEmail,
  sendVerificationCodeEmail,
} from "./lib/mailer.js";
import {
  refundReservedCredits,
  reserveCredits,
  SUBSCRIPTION_VERIFICATION_PENDING,
} from "./lib/credits.js";
import { getOpenAI } from "./lib/openai.js";
import { isRevenueCatServerVerificationConfigured } from "./lib/revenueCat.js";
import {
  PLAN_CREDITS,
  refreshAllDueCredits,
} from "./lib/planCredits.js";
import {
  refreshStalePaidSubscriptionsFromRevenueCat,
  refreshSubscriptionFromRevenueCatServer,
} from "./lib/subscriptionSync.js";
import { authenticateUser } from "./middleware/auth.js";
import { creditGuard } from "./middleware/creditGuard.js";
import userRoutes from "./routes/user.js";

const app = express();

const startupState = {
  databaseReady: false,
  maintenanceReady: false,
  revenueCatMaintenance: null,
  lastError: null,
};

app.get("/health", (req, res) => {
  res.status(200).json({
    ok: true,
    databaseReady: startupState.databaseReady,
    maintenanceReady: startupState.maintenanceReady,
    emailConfigured: Boolean(process.env.RESEND_API_KEY),
    revenueCatServerVerificationConfigured:
      isRevenueCatServerVerificationConfigured(),
    revenueCatMaintenance: startupState.revenueCatMaintenance,
    startupError: startupState.lastError,
    ts: Date.now(),
  });
});

app.use((req, res, next) => {
  console.log("➡️ INCOMING:", req.method, req.url);
  next();
});

app.use(express.json());
app.use(cors());
app.use("/user", userRoutes);

// Health
app.get("/", (req, res) => {
  res.send("🔥 Backend running");
});

app.get("/hello", (req, res) => {
  res.send("Function running ✅");
});

// ================= AUTH =================

const OTP_TTL_MINUTES = 10;
const OTP_RESEND_COOLDOWN_SECONDS = 60;
const OTP_MAX_ATTEMPTS = 5;
const PLAN_LIMITS = PLAN_CREDITS;

function isStrongPassword(password) {
  return typeof password === "string" && password.length >= 6;
}

function generateOtpCode() {
  return `${crypto.randomInt(100000, 1000000)}`;
}

function hashOtpCode(code) {
  return crypto.createHash("sha256").update(code).digest("hex");
}

function getOtpExpiryDate() {
  return new Date(Date.now() + OTP_TTL_MINUTES * 60 * 1000);
}

function getSecondsUntilResend(lastSentAt) {
  if (!lastSentAt) return 0;

  const elapsedMs = Date.now() - new Date(lastSentAt).getTime();
  const remainingMs = OTP_RESEND_COOLDOWN_SECONDS * 1000 - elapsedMs;

  return remainingMs > 0 ? Math.ceil(remainingMs / 1000) : 0;
}

function getRevenueCatWebhookConfig() {
  return {
    authHeader: process.env.REVENUECAT_WEBHOOK_AUTH || "",
    basicEntitlementId:
      process.env.REVENUECAT_BASIC_ENTITLEMENT_ID || "entl48c716552a",
    premiumEntitlementId:
      process.env.REVENUECAT_PREMIUM_ENTITLEMENT_ID || "entl459591f140",
  };
}

function normalizeReferralCode(value) {
  return String(value || "").trim().toUpperCase().replace(/\s+/g, "");
}

async function findReferrerByCode(client, referralCode) {
  const normalizedCode = normalizeReferralCode(referralCode);

  if (!normalizedCode) {
    return null;
  }

  const result = await client.query(
    `
    SELECT id, referral_code
    FROM users
    WHERE UPPER(referral_code) = $1
    LIMIT 1
    `,
    [normalizedCode]
  );

  return result.rows[0] || null;
}

async function ensureUserReferralCode(client, userId) {
  await client.query(
    `
    UPDATE users
    SET referral_code = CONCAT('M4U', id)
    WHERE id = $1
      AND (referral_code IS NULL OR TRIM(referral_code) = '')
    `,
    [userId]
  );
}

async function awardReferralCreditIfEligible(client, invitedUserId) {
  const markResult = await client.query(
    `
    UPDATE users
    SET referral_rewarded_at = NOW()
    WHERE id = $1
      AND referred_by_user_id IS NOT NULL
      AND referral_rewarded_at IS NULL
    RETURNING referred_by_user_id
    `,
    [invitedUserId]
  );

  if (!markResult.rows.length) {
    return { awarded: false };
  }

  const referrerId = markResult.rows[0].referred_by_user_id;

  await client.query(
    `
    UPDATE users
    SET extra_credits = extra_credits + 1
    WHERE id = $1
    `,
    [referrerId]
  );

  return { awarded: true, referrerId };
}

function extractCandidateUserIdsFromRevenueCatEvent(event) {
  const candidates = [
    event?.app_user_id,
    event?.original_app_user_id,
    ...(Array.isArray(event?.aliases) ? event.aliases : []),
    ...(Array.isArray(event?.transferred_from) ? event.transferred_from : []),
    ...(Array.isArray(event?.transferred_to) ? event.transferred_to : []),
  ];

  return [...new Set(
    candidates
      .map((value) => String(value || "").trim())
      .filter((value) => /^[0-9]+$/.test(value))
  )];
}

function getPlanFromRevenueCatEntitlements(entitlementIds = [], productId = "") {
  const { basicEntitlementId, premiumEntitlementId } =
    getRevenueCatWebhookConfig();

  const normalized = entitlementIds
    .map((item) => String(item || "").trim().toLowerCase())
      .filter(Boolean);
  const normalizedProductId = String(productId || "").trim().toLowerCase();

  if (normalizedProductId.includes("premium")) {
    return "premium";
  }

  if (normalizedProductId.includes("basic")) {
    return "basic";
  }

  const premiumKeys = [
    premiumEntitlementId,
    "m4u premium",
    "premium",
  ].map((item) => String(item || "").trim().toLowerCase());
  const basicKeys = [
    basicEntitlementId,
    "m4u basic",
    "basic",
  ].map((item) => String(item || "").trim().toLowerCase());

  if (normalized.some((item) => premiumKeys.includes(item))) {
    return "premium";
  }

  if (normalized.some((item) => basicKeys.includes(item))) {
    return "basic";
  }

  return "free";
}

async function updateUserPlanFromRevenueCat(
  userId,
  nextPlan,
  {
    refillCredits = false,
    expiresAt = null,
    environment = null,
    productId = null,
  } = {}
) {
  const result = await pool.query(
    `
    SELECT plan, credits, extra_credits, subscription_expires_at
    FROM users
    WHERE id = $1
    `,
    [userId]
  );

  if (!result.rows.length) {
    return { updated: false, reason: "User not found" };
  }

  const currentUser = result.rows[0];
  const currentPlan = currentUser.plan || "free";

  await pool.query(
    `
    UPDATE users
    SET
      plan = $1::varchar,
      credits = CASE
        WHEN plan = $1::varchar AND NOT $4 THEN credits
        ELSE $2
      END,
      extra_credits = CASE
        WHEN plan = $1::varchar THEN extra_credits
        ELSE 0
      END,
      last_credit_reset = CASE
        WHEN plan = $1::varchar AND NOT $4 THEN last_credit_reset
        ELSE NOW()
      END,
      subscription_expires_at = $5,
      subscription_environment = $6,
      subscription_product_id = $7,
      subscription_last_synced_at = NOW()
    WHERE id = $3
    `,
    [
      nextPlan,
      PLAN_LIMITS[nextPlan] || PLAN_LIMITS.free,
      userId,
      refillCredits,
      expiresAt,
      environment,
      productId,
    ]
  );

  return {
    updated: true,
    previousPlan: currentPlan,
    nextPlan,
    creditsRefilled: refillCredits || currentPlan !== nextPlan,
  };
}

async function handleRevenueCatWebhookEvent(event) {
  const eventType = String(event?.type || "").trim();

  if (!eventType || eventType === "TEST") {
    return;
  }

  const candidateUserIds = extractCandidateUserIdsFromRevenueCatEvent(event);

  if (!candidateUserIds.length) {
    console.log("RevenueCat webhook ignored: no numeric app user id found");
    return;
  }

  const entitlementIds = Array.isArray(event?.entitlement_ids)
    ? event.entitlement_ids
    : event?.entitlement_id
      ? [event.entitlement_id]
      : [];
  const productId = event?.product_id || "";
  const expirationCandidates = [
    Number(event?.expiration_at_ms),
    Number(event?.grace_period_expiration_at_ms),
  ].filter((value) => Number.isFinite(value) && value > 0);
  const expirationAtMs = expirationCandidates.length
    ? Math.max(...expirationCandidates)
    : null;
  const expiresAt = expirationAtMs
    ? new Date(expirationAtMs).toISOString()
    : null;
  const environment = String(event?.environment || "").trim() || null;

  let nextPlan = null;

  switch (eventType) {
    case "INITIAL_PURCHASE":
    case "RENEWAL":
    case "PRODUCT_CHANGE":
    case "UNCANCELLATION":
    case "SUBSCRIPTION_EXTENDED":
    case "TEMPORARY_ENTITLEMENT_GRANT":
    case "NON_RENEWING_PURCHASE":
      nextPlan = getPlanFromRevenueCatEntitlements(entitlementIds, productId);
      break;
    case "EXPIRATION":
      nextPlan = "free";
      break;
    case "CANCELLATION":
    case "BILLING_ISSUE":
      nextPlan = getPlanFromRevenueCatEntitlements(entitlementIds, productId);
      break;
    case "TRANSFER":
    case "SUBSCRIPTION_PAUSED":
      break;
    default:
      return;
  }

  if (isRevenueCatServerVerificationConfigured()) {
    for (const userId of candidateUserIds) {
      const plan = await refreshSubscriptionFromRevenueCatServer(userId, { force: true });
      if (eventType !== "TRANSFER" && plan !== null) return;
    }
    return;
  }

  if (!nextPlan || (nextPlan !== "free" && !(expirationAtMs > Date.now()))) {
    return;
  }

  // License-test renewals are accelerated to minutes. The monthly credit
  // scheduler owns recurring refills so sandbox renewals cannot repeatedly
  // replenish a user's balance.
  const shouldRefillCredits = eventType === "INITIAL_PURCHASE";

  for (const userId of candidateUserIds) {
    const syncResult = await updateUserPlanFromRevenueCat(userId, nextPlan, {
      refillCredits: shouldRefillCredits,
      expiresAt,
      environment,
      productId: productId || null,
    });
    if (syncResult.updated) {
      console.log(
        `RevenueCat sync: user ${userId} plan updated from ${syncResult.previousPlan} to ${syncResult.nextPlan} via ${eventType}`
      );
      return;
    }
  }

  console.log(
    `RevenueCat sync: no plan change applied for event ${eventType} and candidate ids ${candidateUserIds.join(", ")}`
  );
}

app.post("/integrations/revenuecat/webhook", async (req, res) => {
  const event = req.body?.event;
  const eventId = String(event?.id || "").trim();

  try {
    const { authHeader } = getRevenueCatWebhookConfig();
    const requestAuthHeader = req.headers.authorization || "";

    if (!authHeader) {
      return res.status(503).json({ error: "Webhook authorization is not configured" });
    }

    if (requestAuthHeader !== authHeader) {
      return res.status(401).json({ error: "Unauthorized webhook" });
    }

    if (eventId) {
      const claim = await pool.query(
        `
        INSERT INTO revenuecat_webhook_events (event_id, event_type)
        VALUES ($1, $2)
        ON CONFLICT (event_id) DO NOTHING
        RETURNING event_id
        `,
        [eventId, String(event?.type || "UNKNOWN")]
      );

      if (!claim.rows.length) {
        return res.status(200).json({ received: true, duplicate: true });
      }
    }

    await handleRevenueCatWebhookEvent(event);
    return res.status(200).json({ received: true });
  } catch (err) {
    console.error("RevenueCat webhook error:", err);

    if (eventId) {
      await pool.query(
        `DELETE FROM revenuecat_webhook_events WHERE event_id = $1`,
        [eventId]
      ).catch((cleanupError) => {
        console.error("RevenueCat webhook claim cleanup error:", cleanupError);
      });
    }

    return res.status(500).json({ received: false });
  }
});

app.post("/auth/signup", async (req, res) => {
  const client = await pool.connect();

  try {
    const { firstName, lastName, phoneNumber, email, password, referralCode } =
      req.body;

    if (
      !firstName?.trim() ||
      !lastName?.trim() ||
      !phoneNumber?.trim() ||
      !email?.trim() ||
      !password?.trim()
    ) {
      return res.status(400).json({ message: "All fields are required" });
    }

    if (!isStrongPassword(password)) {
      return res.status(400).json({
        message: "Password must be at least 6 characters",
      });
    }

    const normalizedEmail = email.trim().toLowerCase();
    const normalizedReferralCode = normalizeReferralCode(referralCode);
    const passwordHash = await bcrypt.hash(password, 10);
    const verificationCode = generateOtpCode();
    const verificationCodeHash = hashOtpCode(verificationCode);
    const verificationExpires = getOtpExpiryDate();

    await client.query("BEGIN");

    let referredByUserId = null;

    if (normalizedReferralCode) {
      const referrer = await findReferrerByCode(client, normalizedReferralCode);

      if (!referrer) {
        await client.query("ROLLBACK");
        return res.status(400).json({
          message: "Referral code is invalid",
        });
      }

      referredByUserId = referrer.id;
    }

    const existingUser = await client.query(
      "SELECT id, email_verified FROM users WHERE email = $1",
      [normalizedEmail]
    );

    if (existingUser.rows.length > 0) {
      const existing = existingUser.rows[0];

      if (referredByUserId && Number(referredByUserId) === Number(existing.id)) {
        await client.query("ROLLBACK");
        return res.status(400).json({
          message: "You cannot use your own referral code",
        });
      }

      if (!existing.email_verified) {
        await client.query(
          `
          UPDATE users
          SET
            first_name = $1,
            last_name = $2,
            phone_number = $3,
            password_hash = $4,
            email_verification_code_hash = $5,
            email_verification_expires = $6,
            email_verification_attempts = 0,
            email_verification_last_sent_at = NOW(),
            referred_by_user_id = COALESCE($7, referred_by_user_id)
          WHERE email = $8
          `,
          [
            firstName.trim(),
            lastName.trim(),
            phoneNumber.trim(),
            passwordHash,
            verificationCodeHash,
            verificationExpires,
            referredByUserId,
            normalizedEmail,
          ]
        );

        await client.query("COMMIT");

        let emailDeliveryPending = false;
        try {
          await sendVerificationCodeEmail(normalizedEmail, verificationCode);
        } catch (emailError) {
          emailDeliveryPending = true;
          console.error("Verification email delivery failed:", emailError);
        }

        return res.status(200).json({
          message: emailDeliveryPending
            ? "Your account is ready, but the verification email could not be sent. Tap resend on the verification screen."
            : "This email is already registered but not yet verified. A new verification code has been sent.",
          requiresEmailVerification: true,
          emailDeliveryPending,
          email: normalizedEmail,
        });
      }

      await client.query("ROLLBACK");
      return res.status(409).json({
        message: "User already exists",
      });
    }

    const insertedUser = await client.query(
      `
      INSERT INTO users (
        first_name,
        last_name,
        phone_number,
        email,
        password_hash,
        plan,
        credits,
        extra_credits,
        referred_by_user_id,
        email_verified,
        email_verification_code_hash,
        email_verification_expires,
        email_verification_attempts,
        email_verification_last_sent_at
      )
      VALUES ($1, $2, $3, $4, $5, 'free', $9, 0, $6, false, $7, $8, 0, NOW())
      RETURNING id
      `,
      [
        firstName.trim(),
        lastName.trim(),
        phoneNumber.trim(),
        normalizedEmail,
        passwordHash,
        referredByUserId,
        verificationCodeHash,
        verificationExpires,
        PLAN_LIMITS.free,
      ]
    );

    await ensureUserReferralCode(client, insertedUser.rows[0].id);

    await client.query("COMMIT");

    let emailDeliveryPending = false;
    try {
      await sendVerificationCodeEmail(normalizedEmail, verificationCode);
    } catch (emailError) {
      emailDeliveryPending = true;
      console.error("Verification email delivery failed:", emailError);
    }

    res.status(201).json({
      message: emailDeliveryPending
        ? "Account created, but the verification email could not be sent. Tap resend on the verification screen."
        : "Account created successfully. Enter the verification code sent to your email.",
      requiresEmailVerification: true,
      emailDeliveryPending,
      email: normalizedEmail,
    });
  } catch (err) {
    await client.query("ROLLBACK");
    console.error("Signup error:", err);
    res.status(500).json({ message: "Internal server error" });
  } finally {
    client.release();
  }
});

app.get("/auth/verify-email", async (_req, res) => {
  res
    .status(410)
    .send(
      "Email verification links are no longer supported. Please open the app and enter the verification code sent to your email."
    );
});

app.post("/auth/verify-email-otp", async (req, res) => {
  const client = await pool.connect();

  try {
    const { email, code } = req.body;

    if (!email?.trim() || !code?.trim()) {
      return res.status(400).json({ message: "Email and verification code are required" });
    }

    const normalizedEmail = email.trim().toLowerCase();
    await client.query("BEGIN");

    const result = await client.query(
      `
      SELECT
        id,
        email_verified,
        referred_by_user_id,
        referral_rewarded_at,
        email_verification_code_hash,
        email_verification_expires,
        email_verification_attempts
      FROM users
      WHERE email = $1
      `,
      [normalizedEmail]
    );

    if (result.rows.length === 0) {
      await client.query("ROLLBACK");
      return res.status(400).json({ message: "Invalid email or verification code" });
    }

    const user = result.rows[0];

    if (user.email_verified) {
      await client.query("ROLLBACK");
      return res.json({ message: "Email already verified. You can now log in." });
    }

    if (
      !user.email_verification_code_hash ||
      !user.email_verification_expires ||
      new Date(user.email_verification_expires).getTime() < Date.now()
    ) {
      await client.query("ROLLBACK");
      return res.status(400).json({ message: "Verification code is invalid or expired" });
    }

    if ((user.email_verification_attempts || 0) >= OTP_MAX_ATTEMPTS) {
      await client.query("ROLLBACK");
      return res.status(400).json({
        message: "Too many failed attempts. Please request a new verification code.",
      });
    }

    if (hashOtpCode(code.trim()) !== user.email_verification_code_hash) {
      const attempts = (user.email_verification_attempts || 0) + 1;

      await client.query(
        `
        UPDATE users
        SET
          email_verification_attempts = $1,
          email_verification_code_hash = CASE
            WHEN $1 >= $2 THEN NULL
            ELSE email_verification_code_hash
          END,
          email_verification_expires = CASE
            WHEN $1 >= $2 THEN NULL
            ELSE email_verification_expires
          END
        WHERE id = $3
        `,
        [attempts, OTP_MAX_ATTEMPTS, user.id]
      );

      await client.query("COMMIT");
      return res.status(400).json({
        message:
          attempts >= OTP_MAX_ATTEMPTS
            ? "Too many failed attempts. Please request a new verification code."
            : "Invalid verification code",
      });
    }

    await client.query(
      `
      UPDATE users
      SET
        email_verified = true,
        email_verification_code_hash = NULL,
        email_verification_expires = NULL,
        email_verification_attempts = 0
      WHERE id = $1
      `,
      [user.id]
    );

    await awardReferralCreditIfEligible(client, user.id);

    await client.query("COMMIT");

    res.json({ message: "Email verified successfully. You can now log in." });
  } catch (err) {
    try {
      await client.query("ROLLBACK");
    } catch {}
    console.error("Email verification error:", err);
    res.status(500).json({ message: "Internal server error" });
  } finally {
    client.release();
  }
});

app.post("/auth/resend-verification-code", async (req, res) => {
  try {
    const { email } = req.body;

    if (!email?.trim()) {
      return res.status(400).json({ message: "Email is required" });
    }

    const normalizedEmail = email.trim().toLowerCase();
    const result = await pool.query(
      `
      SELECT id, email_verified, email_verification_last_sent_at
      FROM users
      WHERE email = $1
      `,
      [normalizedEmail]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({ message: "Account not found" });
    }

    const user = result.rows[0];

    if (user.email_verified) {
      return res.status(400).json({ message: "This account is already verified" });
    }

    const secondsUntilResend = getSecondsUntilResend(user.email_verification_last_sent_at);
    if (secondsUntilResend > 0) {
      return res.status(429).json({
        message: `Please wait ${secondsUntilResend} seconds before requesting another code`,
      });
    }

    const verificationCode = generateOtpCode();

    await pool.query(
      `
      UPDATE users
      SET
        email_verification_code_hash = $1,
        email_verification_expires = $2,
        email_verification_attempts = 0,
        email_verification_last_sent_at = NOW()
      WHERE id = $3
      `,
      [hashOtpCode(verificationCode), getOtpExpiryDate(), user.id]
    );

    try {
      await sendVerificationCodeEmail(normalizedEmail, verificationCode);
    } catch (emailError) {
      console.error("Verification email resend failed:", emailError);
      return res.status(503).json({
        code: "EMAIL_DELIVERY_FAILED",
        message:
          "We could not send the verification email right now. Please try again shortly.",
      });
    }

    res.json({ message: "A new verification code has been sent to your email." });
  } catch (err) {
    console.error("Resend verification code error:", err);
    res.status(500).json({ message: "Internal server error" });
  }
});

app.post("/auth/forgot-password", async (req, res) => {
  try {
    const { email } = req.body;

    if (!email?.trim()) {
      return res.status(400).json({ message: "Email is required" });
    }

    const normalizedEmail = email.trim().toLowerCase();
    const result = await pool.query(
      `
      SELECT id, email_verified, password_reset_last_sent_at
      FROM users
      WHERE email = $1
      `,
      [normalizedEmail]
    );

    if (result.rows.length > 0) {
      const user = result.rows[0];

      if (user.email_verified) {
        const secondsUntilResend = getSecondsUntilResend(user.password_reset_last_sent_at);

        if (secondsUntilResend === 0) {
          const resetCode = generateOtpCode();

          await pool.query(
            `
            UPDATE users
            SET
              password_reset_code_hash = $1,
              password_reset_expires = $2,
              password_reset_attempts = 0,
              password_reset_last_sent_at = NOW()
            WHERE id = $3
            `,
            [hashOtpCode(resetCode), getOtpExpiryDate(), user.id]
          );

          await sendPasswordResetCodeEmail(normalizedEmail, resetCode);
        }
      }
    }

    res.json({
      message: "If an account with that email exists, a password reset code has been sent.",
    });
  } catch (err) {
    console.error("Forgot password error:", err);
    res.status(500).json({ message: "Internal server error" });
  }
});

app.post("/auth/reset-password", async (req, res) => {
  try {
    const { email, code, password } = req.body;

    if (!email?.trim() || !code?.trim() || !password?.trim()) {
      return res.status(400).json({ message: "Email, reset code, and new password are required" });
    }

    if (!isStrongPassword(password)) {
      return res.status(400).json({
        message: "Password must be at least 6 characters",
      });
    }

    const normalizedEmail = email.trim().toLowerCase();
    const result = await pool.query(
      `
      SELECT
        id,
        password_reset_code_hash,
        password_reset_expires,
        password_reset_attempts
      FROM users
      WHERE email = $1
      `,
      [normalizedEmail]
    );

    if (result.rows.length === 0) {
      return res.status(400).json({ message: "Invalid email or reset code" });
    }

    const user = result.rows[0];

    if (
      !user.password_reset_code_hash ||
      !user.password_reset_expires ||
      new Date(user.password_reset_expires).getTime() < Date.now()
    ) {
      return res.status(400).json({ message: "Reset code is invalid or expired" });
    }

    if ((user.password_reset_attempts || 0) >= OTP_MAX_ATTEMPTS) {
      return res.status(400).json({
        message: "Too many failed attempts. Please request a new password reset code.",
      });
    }

    if (hashOtpCode(code.trim()) !== user.password_reset_code_hash) {
      const attempts = (user.password_reset_attempts || 0) + 1;

      await pool.query(
        `
        UPDATE users
        SET
          password_reset_attempts = $1,
          password_reset_code_hash = CASE
            WHEN $1 >= $2 THEN NULL
            ELSE password_reset_code_hash
          END,
          password_reset_expires = CASE
            WHEN $1 >= $2 THEN NULL
            ELSE password_reset_expires
          END
        WHERE id = $3
        `,
        [attempts, OTP_MAX_ATTEMPTS, user.id]
      );

      return res.status(400).json({
        message:
          attempts >= OTP_MAX_ATTEMPTS
            ? "Too many failed attempts. Please request a new password reset code."
            : "Invalid reset code",
      });
    }

    const passwordHash = await bcrypt.hash(password, 10);

    await pool.query(
      `
      UPDATE users
      SET
        password_hash = $1,
        password_reset_code_hash = NULL,
        password_reset_expires = NULL,
        password_reset_attempts = 0
      WHERE id = $2
      `,
      [passwordHash, user.id]
    );

    res.json({ message: "Password reset successful. You can now log in." });
  } catch (err) {
    console.error("Reset password error:", err);
    res.status(500).json({ message: "Internal server error" });
  }
});

app.post("/auth/login", async (req, res) => {
  try {
    const { email, password } = req.body;

    if (!email || !password) {
      return res.status(400).json({ message: "Email and password required" });
    }

    const normalizedEmail = email.trim().toLowerCase();

    const result = await pool.query(
      `
      SELECT id, email, password_hash, plan, credits, extra_credits, email_verified
      FROM users
      WHERE email = $1
      `,
      [normalizedEmail]
    );

    if (result.rows.length === 0) {
      return res.status(401).json({ message: "Invalid credentials" });
    }

    const user = result.rows[0];

    const isMatch = await bcrypt.compare(password, user.password_hash);
    if (!isMatch) {
      return res.status(401).json({ message: "Invalid credentials" });
    }

    if (!user.email_verified) {
      return res.status(403).json({
        message: "Please verify your email address before logging in",
        requiresEmailVerification: true,
        email: user.email,
      });
    }

    const token = jwt.sign(
      {
        id: user.id,
        plan: user.plan,
        credits: user.credits,
        extraCredits: user.extra_credits,
      },
      process.env.JWT_SECRET,
      { expiresIn: "365d" }
    );

    res.json({
      token,
      user: {
        id: user.id,
        email: user.email,
        plan: user.plan,
        credits: user.credits,
        extraCredits: user.extra_credits,
      },
    });
  } catch (err) {
    console.error("Login error:", err);
    res.status(500).json({ message: "Internal server error" });
  }
});

app.post("/ads/reward", authenticateUser, async (req, res) => {
  try {
    const userId = req.user.id;

    const { rows } = await pool.query(
      `
      SELECT plan, credits, extra_credits
      FROM users
      WHERE id = $1
      `,
      [userId]
    );

    if (!rows.length) {
      return res.status(404).json({ error: "User not found" });
    }

    const user = rows[0];

    if (user.plan !== "free") {
      return res.status(403).json({
        error: "Ad rewards are available to free users only",
      });
    }

    const updated = await pool.query(
      `
      UPDATE users
      SET extra_credits = extra_credits + 1
      WHERE id = $1
      RETURNING credits, extra_credits
      `,
      [userId]
    );

    const balance = updated.rows[0];

    res.json({
      success: true,
      added: 1,
      totalCredits: balance.credits + balance.extra_credits,
      message: "Credit added successfully",
    });
  } catch (err) {
    console.error("Ad reward error:", err);
    res.status(500).json({ error: "Failed to add ad credit" });
  }
});

app.post("/feedback", authenticateUser, async (req, res) => {
  try {
    const userId = req.user.id;
    const { message, category, rating } = req.body;
    const normalizedRating = Number(rating);

    if (!Number.isInteger(normalizedRating) || normalizedRating < 1 || normalizedRating > 5) {
      return res.status(400).json({
        error: "Please select a rating from 1 to 5 stars",
      });
    }

    const result = await pool.query(
      `
      SELECT first_name, last_name, email, plan
      FROM users
      WHERE id = $1
      `,
      [userId]
    );

    if (!result.rows.length) {
      return res.status(404).json({ error: "User not found" });
    }

    const user = result.rows[0];
    const fullName = [user.first_name, user.last_name].filter(Boolean).join(" ").trim();

    await sendFeedbackEmail({
      userId,
      name: fullName,
      email: user.email,
      plan: user.plan,
      category: category?.trim() || "General",
      rating: normalizedRating,
      message: String(message || "").trim(),
    });

    res.json({
      success: true,
      message: "Thanks for your feedback. We really appreciate it.",
    });
  } catch (err) {
    console.error("Feedback submission error:", err);
    res.status(500).json({ error: "Failed to send feedback right now" });
  }
});

// ================= GOOGLE AUTH =================

app.post("/auth/google", async (req, res) => {
  try {
    const { email, firstName, lastName, referralCode } = req.body;

    if (!email) {
      return res.status(400).json({ message: "Email required" });
    }

    const normalizedEmail = email.trim().toLowerCase();
    const normalizedReferralCode = normalizeReferralCode(referralCode);

    let result = await pool.query(
      `
      SELECT id, email, first_name, last_name, plan, credits, extra_credits, email_verified
      FROM users
      WHERE email = $1
      `,
      [normalizedEmail]
    );

    let user;

    if (result.rows.length === 0) {
      let referredByUserId = null;

      if (normalizedReferralCode) {
        const referrer = await findReferrerByCode(pool, normalizedReferralCode);

        if (!referrer) {
          return res.status(400).json({
            message: "Referral code is invalid",
          });
        }

        referredByUserId = referrer.id;
      }

      // Google accounts do not use password login, but the users table requires a hash.
      const unusablePasswordHash = await bcrypt.hash(
        crypto.randomBytes(32).toString("hex"),
        10
      );

      const insert = await pool.query(
        `
        INSERT INTO users (
          first_name,
          last_name,
          email,
          password_hash,
          plan,
          credits,
          extra_credits,
          email_verified,
          referred_by_user_id
        )
        VALUES ($1, $2, $3, $4, 'free', $6, 0, true, $5)
        RETURNING id, email, first_name, last_name, plan, credits, extra_credits, email_verified
        `,
        [
          firstName?.trim() || "",
          lastName?.trim() || "",
          normalizedEmail,
          unusablePasswordHash,
          referredByUserId,
          PLAN_LIMITS.free,
        ]
      );

      user = insert.rows[0];
      await ensureUserReferralCode(pool, user.id);
      await awardReferralCreditIfEligible(pool, user.id);
    } else {
      user = result.rows[0];

      // Optional: update missing names / verify existing Google user
      const shouldUpdateNames =
        (!user.first_name && firstName?.trim()) ||
        (!user.last_name && lastName?.trim()) ||
        user.email_verified !== true;

      if (shouldUpdateNames) {
        const updated = await pool.query(
          `
          UPDATE users
          SET
            first_name = COALESCE(NULLIF(first_name, ''), $1),
            last_name = COALESCE(NULLIF(last_name, ''), $2),
            email_verified = true
          WHERE email = $3
          RETURNING id, email, first_name, last_name, plan, credits, extra_credits, email_verified
          `,
          [
            firstName?.trim() || "",
            lastName?.trim() || "",
            normalizedEmail,
          ]
        );

        user = updated.rows[0];
      }
    }

    const token = jwt.sign(
      {
        id: user.id,
        plan: user.plan,
        credits: user.credits,
        extraCredits: user.extra_credits,
      },
      process.env.JWT_SECRET,
      { expiresIn: "365d" }
    );

    res.json({
      token,
      user: {
        id: user.id,
        email: user.email,
        firstName: user.first_name || "",
        lastName: user.last_name || "",
        plan: user.plan,
        credits: user.credits,
        extraCredits: user.extra_credits,
      },
    });
  } catch (err) {
    console.error("Google auth error:", err);
    res.status(500).json({ message: "Google auth failed" });
  }
});

// ================= AI =================

function getModelConfigForPlan(plan) {
  switch ((plan || "free").toLowerCase()) {
    case "premium":
      return {
        primaryModel: process.env.OPENAI_PREMIUM_MODEL || "gpt-5.6-terra",
        fallbackModel: process.env.OPENAI_PREMIUM_FALLBACK_MODEL || "gpt-5.6-luna",
        reasoningEffort: "none",
        temperature: 1.0,
      };
    case "basic":
      return {
        primaryModel: process.env.OPENAI_BASIC_MODEL || "gpt-5.6-luna",
        fallbackModel: process.env.OPENAI_BASIC_FALLBACK_MODEL || "gpt-5.6-terra",
        reasoningEffort: "none",
        temperature: 0.9,
      };
    case "free":
    default:
      return {
        primaryModel: process.env.OPENAI_FREE_MODEL || "gpt-5.6-luna",
        fallbackModel: process.env.OPENAI_FREE_FALLBACK_MODEL || "gpt-5.6-terra",
        reasoningEffort: "none",
        temperature: 0.7,
      };
  }
}

function buildChatCompletionRequest(model, modelConfig, options) {
  const normalizedModel = String(model || "").trim();
  const request = {
    ...options,
    model: normalizedModel,
  };

  // Modern reasoning models only support their default sampling temperature.
  delete request.temperature;

  if (/^gpt-5\.6(?:-|$)/i.test(normalizedModel)) {
    request.reasoning_effort = modelConfig.reasoningEffort || "none";
  }

  return request;
}

function isModelUnavailableError(error) {
  const message = String(
    error?.message || error?.error?.message || error?.response?.data?.error?.message || ""
  ).toLowerCase();
  const code = String(error?.code || error?.error?.code || "").toLowerCase();
  const status = Number(error?.status || error?.response?.status || 0);

  return (
    status === 404 ||
    code === "model_not_found" ||
    message.includes("does not exist") ||
    message.includes("do not have access")
  );
}

async function createChatCompletionWithFallback(openai, modelConfig, options) {
  try {
    return await openai.chat.completions.create(
      buildChatCompletionRequest(modelConfig.primaryModel, modelConfig, options)
    );
  } catch (error) {
    if (
      modelConfig.fallbackModel &&
      modelConfig.fallbackModel !== modelConfig.primaryModel &&
      isModelUnavailableError(error)
    ) {
      console.warn(
        `Primary model "${modelConfig.primaryModel}" unavailable, retrying with "${modelConfig.fallbackModel}".`
      );

      return openai.chat.completions.create(
        buildChatCompletionRequest(modelConfig.fallbackModel, modelConfig, options)
      );
    }

    throw error;
  }
}

function handleAiRouteError(res, error, fallbackMessage) {
  if (error?.statusCode === 401) {
    return res.status(401).json({ message: "Your session has expired. Please log in again." });
  }

  if (error?.statusCode === 402) {
    return res.status(402).json({
      error: "Out of credits",
      upgradeRequired: true,
    });
  }

  return res.status(500).json({
    message: fallbackMessage,
    debug: error.message,
  });
}

function getToneGuidance(tone) {
  switch ((tone || "").trim().toLowerCase()) {
    case "funny":
      return "Use light humor and playful phrasing, but keep it warm and socially natural rather than sounding like a joke generator.";
    case "grateful":
      return "Make the appreciation feel sincere, specific, and emotionally grounded instead of overly formal or exaggerated.";
    case "romantic":
      return "Make it affectionate, intimate, and emotionally soft without sounding cheesy, generic, or overdramatic.";
    case "professional":
      return "Keep it polished, respectful, and clear, while still sounding like a real person instead of a corporate template.";
    case "diplomatic":
      return "Be tactful, measured, and considerate. Balance honesty with sensitivity and avoid harsh or blunt phrasing.";
    case "sarcastic":
      return "Use gentle, controlled sarcasm that feels witty and intentional, not rude, aggressive, or cartoonish.";
    case "angry":
      return "Sound upset and firm, but keep the wording coherent, human, and believable rather than explosive or abusive.";
    case "polite":
      return "Keep the message courteous, smooth, and thoughtful without sounding stiff.";
    case "firm":
      return "Be clear and direct, but not cold. Let the firmness sound human and grounded.";
    case "neutral":
      return "Write a clear, straightforward, and natural message without adding a strong emotional style. Avoid making it overly warm, funny, romantic, dramatic, persuasive, or formal. Focus calmly on the occasion, context, and essential meaning while still sounding like a real person.";
    default:
      return tone
        ? `Honor the requested tone of "${tone}" in a natural, believable way without forcing it.`
        : "Keep the tone natural, balanced, and human.";
  }
}

function getCategoryGuidance(category) {
  switch ((category || "").trim().toLowerCase()) {
    case "birthday":
      return "Make it celebratory and personal. Include warmth, affection, and a detail that makes it feel like it was written for one specific person.";
    case "anniversary":
      return "Focus on shared memories, appreciation, and emotional depth. Let it feel reflective and personal.";
    case "wedding anniversary":
      return "Blend romance, gratitude, and shared history. Make it feel intimate and meaningful.";
    case "new month":
      return "Make it uplifting and forward-looking, but avoid sounding like a generic motivational broadcast.";
    case "new year":
      return "Balance hope, reflection, and fresh-start energy. Keep it human and not overly slogan-like.";
    case "christmas":
      return "Make it festive, warm, and heartfelt. Avoid sounding mass-produced or like a greeting-card cliché.";
    case "wedding":
      return "Sound joyful, affectionate, and celebratory, with a sense of blessing and genuine happiness for the couple.";
    case "apology":
      return "Make it accountable, sincere, and emotionally aware. Avoid defensive language, excuses, or empty generic apologies.";
    case "congratulations":
      return "Celebrate the achievement with specific, believable enthusiasm instead of broad generic praise.";
    case "graduation":
      return "Recognize the effort behind the milestone and sound proud, encouraging, and personal.";
    case "promotion":
      return "Acknowledge the hard work, growth, and deserved success behind the achievement.";
    default:
      return category
        ? `Write it in a way that fits the category "${category}" naturally and convincingly.`
        : "Fit the message naturally to the requested purpose.";
  }
}

function getIndividualLengthGuidance(category) {
  switch ((category || "").trim().toLowerCase()) {
    case "birthday":
    case "congratulations":
    case "graduation":
    case "promotion":
    case "new month":
    case "new year":
    case "christmas":
      return "Keep it punchy, warm, and easy to send as a quick personal message. Prefer one compact paragraph, or two very short paragraphs at most.";
    case "apology":
      return "Allow a little more room for sincerity, accountability, and emotional clarity, but still keep it within one to two short paragraphs.";
    case "romantic":
    case "anniversary":
    case "wedding anniversary":
      return "Let it breathe a little more than a casual text if needed, but keep it intimate, concise, and still within two short paragraphs.";
    case "wedding":
      return "Keep it celebratory and heartfelt, but concise enough to feel like a real personal message rather than a speech.";
    default:
      return "Keep it short enough for a real one-to-one text or WhatsApp message. Default to one short paragraph and never exceed two short paragraphs unless the user explicitly asks for something longer.";
  }
}

function getBusinessToneGuidance(tone) {
  switch ((tone || "").trim().toLowerCase()) {
    case "professional":
      return "Keep the copy clear, polished, and trustworthy without sounding dry or overly corporate.";
    case "persuasive":
      return "Highlight value and encourage action confidently, but avoid sounding pushy, manipulative, or spammy.";
    case "friendly":
      return "Sound approachable, warm, and customer-friendly while staying business-appropriate.";
    case "urgent":
      return "Create momentum and time sensitivity, but keep it credible and not alarmist.";
    case "luxury":
      return "Use refined, elevated language that feels premium and aspirational without sounding exaggerated.";
    case "confident":
      return "Sound assured, competent, and convincing while staying natural and believable.";
    case "warm":
      return "Make the message welcoming and relationship-oriented while still sounding business-focused.";
    case "exciting":
      return "Use energetic wording that feels fresh and lively without becoming noisy or childish.";
    case "direct":
      return "Be concise, punchy, and easy to act on without sounding abrupt.";
    default:
      return tone
        ? `Honor the requested business tone of "${tone}" naturally and convincingly.`
        : "Keep the business message natural, persuasive, and easy to act on.";
  }
}

function getCorporateGoalGuidance(category) {
  switch ((category || "").trim().toLowerCase()) {
    case "promotion":
      return "Focus on visibility, excitement, and a clear reason for the audience to care right now.";
    case "sales":
      return "Emphasize value, problem-solving, and a clear buying motivation without sounding desperate.";
    case "offer":
      return "Lead with the deal clearly, explain the benefit, and make the next step obvious.";
    case "product launch":
      return "Introduce the product as something new and compelling, highlighting the most attractive benefits.";
    case "announcement":
      return "Be clear, informative, and audience-friendly while keeping the writing polished.";
    case "reminder":
      return "Sound helpful and timely rather than nagging. Keep the message easy to scan.";
    case "customer retention":
      return "Reinforce trust, appreciation, and continued value to keep customers engaged.";
    case "holiday campaign":
      return "Blend seasonal energy with promotional clarity. Make it timely and relevant.";
    case "event marketing":
      return "Build anticipation, explain the value of attending, and include a strong invitation.";
    case "follow-up":
      return "Keep it courteous, purposeful, and specific about the next step or expected response.";
    case "email campaign":
      return "Structure the message so it reads well as marketing email copy with a clear hook and call to action.";
    default:
      return category
        ? `Write it in a way that naturally suits the business goal "${category}".`
        : "Fit the business message naturally to the requested purpose.";
  }
}

function getPlatformGuidance(platform) {
  switch ((platform || "").trim().toLowerCase()) {
    case "instagram":
      return "Keep it visually punchy, scroll-stopping, and caption-friendly. Favor short lines, promotional energy, and wording that works well with a clear call to action.";
    case "whatsapp":
      return "Make it feel direct, personal, and easy to read in chat format. It should sound like a business message that still feels human and conversational.";
    case "x":
      return "Keep it concise, sharp, and easy to scan quickly. Focus on one main hook and avoid unnecessary filler.";
    case "facebook":
      return "Balance clarity and warmth, with enough detail to feel informative but not long-winded. It should work well as a public-facing business post.";
    case "email":
      return "Make it read like business email copy with a clear opening hook, useful detail, and strong call to action. Structure it so it feels polished and easy to skim.";
    case "sms":
      return "Keep it short, direct, and immediately actionable. Every word should earn its place.";
    case "linkedin":
      return "Use a professional and credible tone suitable for business audiences. It should sound polished, thoughtful, and brand-safe.";
    case "website":
      return "Make it headline-friendly and polished, with clear value, strong clarity, and wording that could fit a website hero, banner, or featured section.";
    default:
      return platform
        ? `Adapt the wording so it feels appropriate for ${platform}.`
        : "Adapt the writing to the requested platform naturally.";
  }
}

function getLengthGuidance(messageLength) {
  switch ((messageLength || "").trim().toLowerCase()) {
    case "short":
      return "Keep it compact, punchy, and immediately usable.";
    case "long":
      return "Allow more detail, explanation, and structure while staying engaging and readable.";
    case "medium":
    default:
      return "Keep it balanced: detailed enough to persuade, but still concise and easy to scan.";
  }
}

function getReplySituationGuidance(message) {
  const normalized = (message || "").toLowerCase();

  if (
    normalized.includes("sorry") ||
    normalized.includes("apolog") ||
    normalized.includes("forgive")
  ) {
    return "This appears to be an apology or emotionally sensitive exchange, so the reply should feel emotionally aware and genuine.";
  }

  if (
    normalized.includes("congrat") ||
    normalized.includes("well done") ||
    normalized.includes("proud of you")
  ) {
    return "This appears to be a celebratory or encouraging exchange, so the reply can sound appreciative, warm, and naturally happy.";
  }

  if (
    normalized.includes("love") ||
    normalized.includes("miss you") ||
    normalized.includes("dear") ||
    normalized.includes("baby")
  ) {
    return "This appears to be an affectionate or intimate exchange, so the reply should sound soft, personal, and emotionally natural.";
  }

  if (
    normalized.includes("?") ||
    normalized.includes("can you") ||
    normalized.includes("could you") ||
    normalized.includes("would you")
  ) {
    return "This appears to involve a request or question, so the reply should sound direct, relevant, and naturally responsive.";
  }

  if (
    normalized.includes("invite") ||
    normalized.includes("join us") ||
    normalized.includes("come through") ||
    normalized.includes("attend")
  ) {
    return "This appears to be an invitation or social plan, so the reply should feel friendly, specific, and socially natural.";
  }

  if (
    normalized.includes("issue") ||
    normalized.includes("problem") ||
    normalized.includes("disappoint") ||
    normalized.includes("upset")
  ) {
    return "This appears to involve tension or dissatisfaction, so the reply should feel measured, human, and emotionally intelligent.";
  }

  return "Respond directly to the message in a way that feels socially natural, emotionally believable, and context-aware.";
}

app.post("/generate", authenticateUser, creditGuard, async (req, res) => {
  try {
    const {
      mode = "individual",
      tone,
      category,
      name,
      sender,
      relationship,
      context,
      language,
      businessName,
      productName,
      platform,
      audience,
      callToAction,
      messageLength,
    } = req.body;

    if (!category) {
      return res.status(400).json({ error: "Category is required" });
    }

    const finalLanguage = language?.trim() || "English";
    const modelConfig = getModelConfigForPlan(req.currentPlan || req.user.plan);
    const isCorporateMode = String(mode).trim().toLowerCase() === "corporate";
    const toneGuidance = isCorporateMode
      ? getBusinessToneGuidance(tone || "professional")
      : getToneGuidance(tone || "neutral");
    const categoryGuidance = isCorporateMode
      ? getCorporateGoalGuidance(category)
      : getCategoryGuidance(category);
    const platformGuidance = isCorporateMode
      ? getPlatformGuidance(platform)
      : "";
    const lengthGuidance = isCorporateMode
      ? getLengthGuidance(messageLength)
      : "";
    const personalLengthGuidance = getIndividualLengthGuidance(category);
    const senderGuidance = sender?.trim()
      ? `If it feels natural, you may include the sender's name "${sender.trim()}" in a short sign-off or closing.`
      : "Do not add a signature, sender label, placeholder name, or anything like '[Your Name]', 'Warm regards, [Your Name]', or 'From, [Name]'.";
    const individualPromptDetails = [
      `Tone: ${tone || "neutral"}`,
      name?.trim() ? `Recipient name: ${name.trim()}` : "",
      sender?.trim() ? `Sender's name: ${sender.trim()}` : "",
      relationship?.trim()
        ? `Relationship to sender: ${relationship.trim()}`
        : "",
      context?.trim()
        ? `Context and details to include: ${context.trim()}`
        : "Context and details to include: None",
      `Length guidance: ${personalLengthGuidance}`,
      `Sender guidance: ${senderGuidance}`,
    ]
      .filter(Boolean)
      .join("\n");

    const openai = getOpenAI();
    const completion = await createChatCompletionWithFallback(openai, modelConfig, {
      messages: [
        {
          role: "system",
          content: isCorporateMode
            ? `You are a skilled business copywriter for small businesses, creators, and brands.

Write marketing and business messages that sound natural, credible, and audience-aware.
Keep the writing persuasive and polished without sounding spammy, robotic, or like generic ad copy.
Adapt the message to the requested platform, business goal, audience, and tone.
Use clear benefits, natural wording, and a believable call to action.
Do not sound like a stiff corporate memo, a template, or an AI assistant.
Unless the user explicitly asks for a long message, keep it readable and easy to use immediately.`
            : `You are a thoughtful personal message writer.

Write messages that sound human, natural, and emotionally believable.
Use a conversational tone with subtle emotional nuance.
Let the writing feel personal and slightly imperfect in a realistic way, not robotic or over-polished.
Avoid generic filler, stiff phrasing, cliches, and repetitive stock expressions.
Do not sound like a template, an assistant, or a formal corporate writer.
Vary sentence rhythm and structure naturally.
Keep the message appropriate to the user's requested tone and context.
Keep the message short and suitable for one-to-one personal messaging apps like text and WhatsApp.
Default to one short paragraph and never exceed two short paragraphs unless the user explicitly asks for something longer.
Follow any category-specific length guidance provided in the user prompt.
Do not add a signature, sender placeholder, or closing name unless the sender's name is explicitly provided and it fits naturally.

IMPORTANT: You must write the entire response in ${finalLanguage}. If that is not possible, use English.`,
        },
        {
          role: "user",
          content: isCorporateMode
            ? `Write a ${category} business message.

Tone: ${tone || "professional"}
Business name: ${businessName || "Not specified"}
Product or service: ${productName || "Not specified"}
Platform: ${platform || "Not specified"}
Target audience: ${audience || "Not specified"}
Message length: ${messageLength || "Medium"}
Offer details and campaign context: ${context || "None"}
Call to action to include: ${callToAction || "Not specified"}

Business goal guidance: ${categoryGuidance}
Business tone guidance: ${toneGuidance}
Platform guidance: ${platformGuidance}
Length guidance: ${lengthGuidance}

Make it sound like thoughtful, effective business copy a real brand could send.
Keep it audience-aware, natural, and persuasive.
Avoid generic buzzwords, robotic ad language, and empty hype.`
            : `Write a ${category} message that feels personal and authentic.

${individualPromptDetails}

Category guidance: ${categoryGuidance}
Tone guidance: ${toneGuidance}

Make it sound natural, heartfelt when appropriate, and like something a real person would send.
Avoid generic phrases. Include emotional nuance and conversational warmth.
If helpful, use small human touches like natural wording, slight imperfection, or specific emotional detail, but do not make the writing sloppy.
Keep it concise and immediately usable as a personal message.`,
        },
      ],
      temperature: modelConfig.temperature,
    });

    res.json({
      result: completion.choices[0].message.content,
      remainingCredits: req.remainingCredits,
    });
  } catch (error) {
    console.error("❌ AI ERROR:", error);
    return handleAiRouteError(res, error, "AI generation failed");
  }
});

app.post(
  "/generate-card-text",
  authenticateUser,
  creditGuard,
  async (req, res) => {
    try {
      const {
        mode,
        category,
        tone,
        context,
        recipientName,
        productName,
        platform,
        audience,
        callToAction,
        language,
      } = req.body;

      if (!category?.trim()) {
        return res.status(400).json({ error: "Category is required" });
      }

      const finalLanguage = language?.trim() || "English";
      const isCorporateCard = String(mode || "individual").toLowerCase() === "corporate";
      const modelConfig = getModelConfigForPlan(req.currentPlan || req.user.plan);
      const openai = getOpenAI();
      const completion = await createChatCompletionWithFallback(openai, modelConfig, {
        messages: [
          {
            role: "system",
            content: `${isCorporateCard
              ? "You write concise promotional card copy for businesses that looks polished when placed on an image."
              : "You write concise greeting-card copy that looks elegant when placed on an image."}

Return exactly two lines in this format:
HEADLINE: a short headline of no more than 5 words
MESSAGE: one ${isCorporateCard ? "clear, persuasive promotional" : "natural card"} message of no more than 24 words

Do not use markdown, quotation marks, placeholders, signatures, hashtags, or emojis.
Do not repeat the headline in the message.
Keep the wording human, memorable, and suitable for a visual ${isCorporateCard ? "business campaign card" : "greeting card"}.
${isCorporateCard ? "Mention the offer or product naturally and include a brief call to action when one is supplied." : ""}
Write both lines entirely in ${finalLanguage}.`,
          },
          {
            role: "user",
            content: `Create short ${isCorporateCard ? "business campaign card" : "greeting-card"} copy.

Occasion: ${category.trim()}
Tone: ${tone?.trim() || "Neutral"}
${isCorporateCard
  ? `Product or service: ${String(productName || "Not specified").trim()}
Platform: ${String(platform || "Not specified").trim()}
Target audience: ${String(audience || recipientName || "Not specified").trim()}
Call to action: ${String(callToAction || "Not specified").trim()}`
  : `Recipient: ${recipientName?.trim() || "Not specified"}`}
Context from the original message: ${context?.trim() || "None"}

Tone guidance: ${getToneGuidance(tone || "neutral")}
Occasion guidance: ${getCategoryGuidance(category)}`,
          },
        ],
        temperature: Math.min(modelConfig.temperature, 0.9),
      });

      const rawCopy = String(completion.choices[0].message.content || "").trim();
      const lines = rawCopy.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
      const headlineLine = lines.find((line) => /^headline\s*:/i.test(line));
      const messageLine = lines.find((line) => /^message\s*:/i.test(line));
      const headline = String(headlineLine || lines[0] || category)
        .replace(/^headline\s*:/i, "")
        .trim();
      const message = String(messageLine || lines.slice(1).join(" ") || rawCopy)
        .replace(/^message\s*:/i, "")
        .trim();

      res.json({
        headline,
        message,
        remainingCredits: req.remainingCredits,
      });
    } catch (error) {
      console.error("Card text generation error:", error);
      return handleAiRouteError(res, error, "Card text generation failed");
    }
  }
);

app.post("/card-export/charge", authenticateUser, async (req, res) => {
  try {
    const reservation = await reserveCredits(req.user.id, 1);

    if (reservation.status === "missing") {
      return res.status(401).json({ error: "User not found" });
    }

    if (reservation.status === "verification_pending") {
      return res.status(503).json({ error: SUBSCRIPTION_VERIFICATION_PENDING });
    }

    if (reservation.status === "insufficient") {
      return res.status(402).json({
        error: "You need at least 1 credit to export edited card wording.",
      });
    }

    res.json({
      charged: 1,
      remainingCredits: reservation.remainingCredits,
    });
  } catch (error) {
    console.error("Card export credit charge failed:", error);
    res.status(500).json({
      error: "Unable to authorize this card export right now.",
    });
  }
});

app.post(
  "/generate-card-template",
  authenticateUser,
  async (req, res) => {
    const creditCost = 5;
    let reservation = null;

    try {
      const category = String(req.body?.category || "Special occasion").trim().slice(0, 80);
      const tone = String(req.body?.tone || "Neutral").trim().slice(0, 60);
      const description = String(req.body?.description || "").trim().slice(0, 500);
      const requestedSize = String(req.body?.cardSize || "portrait").toLowerCase();
      const imageSizes = {
        portrait: "1024x1280",
        square: "1024x1024",
        story: "1024x1824",
      };
      const imageSize = imageSizes[requestedSize] || imageSizes.portrait;

      reservation = await reserveCredits(req.user.id, creditCost);

      if (reservation.status === "missing") {
        return res.status(401).json({ error: "User not found" });
      }

      if (reservation.status === "verification_pending") {
        return res.status(503).json({ error: SUBSCRIPTION_VERIFICATION_PENDING });
      }

      if (reservation.status === "insufficient") {
        return res.status(402).json({
          error: `You need at least ${creditCost} credits to generate an AI template.`,
          requiredCredits: creditCost,
        });
      }

      const openai = getOpenAI();
      const result = await openai.images.generate({
        model: process.env.OPENAI_IMAGE_MODEL || "gpt-image-2",
        quality: "medium",
        size: imageSize,
        prompt: `Create an elegant, original greeting-card background for ${category}.

Visual mood: ${tone}.
${description ? `User's design direction: ${description}.` : "Use tasteful, contemporary visual styling appropriate to the occasion."}

The image will be used behind editable text in a mobile greeting-card app. Preserve calm, uncluttered negative space in the central area for a headline and short message. Place decorative detail mainly around the edges. Use strong visual hierarchy, beautiful lighting, polished colors, and a premium card-design finish.

Do not include any words, letters, numbers, typography, logos, signatures, watermarks, borders, UI elements, or mockup frames. Produce only the finished background artwork.`,
      });

      const imageBase64 = result.data?.[0]?.b64_json;
      if (!imageBase64) {
        throw new Error("The image service did not return template artwork.");
      }

      return res.json({
        imageBase64,
        mimeType: "image/png",
        remainingCredits: reservation.remainingCredits,
        creditCost,
      });
    } catch (error) {
      if (reservation?.status === "reserved") {
        try {
          await refundReservedCredits(req.user.id, reservation);
        } catch (refundError) {
          console.error("AI template credit refund error:", refundError);
        }
      }

      console.error("AI card template generation error:", error);
      return res.status(500).json({
        error: "Unable to generate a template right now. Your credits were not charged.",
      });
    }
  }
);

// Respond
app.post("/respond", authenticateUser, creditGuard, async (req, res) => {
  try {
    const { message, tone, language } = req.body;

    if (!message) {
      return res.status(400).json({ error: "Message required" });
    }

    const finalLanguage = language?.trim() || "English";
    const modelConfig = getModelConfigForPlan(req.currentPlan || req.user.plan);
    const toneGuidance = getToneGuidance(tone || "polite");
    const replySituationGuidance = getReplySituationGuidance(message);

    const openai = getOpenAI();
    const completion = await createChatCompletionWithFallback(openai, modelConfig, {
      messages: [
        {
          role: "system",
          content: `You write replies that feel human, relaxed, and socially natural.
Avoid robotic phrasing, generic polite filler, and overly perfect wording.
Keep the reply believable, emotionally aware, and conversational.
Match the user's requested tone without sounding forced.
Let the reply sound like something a real person would actually send in chat or text.
Keep it relevant to the message instead of drifting into generic filler.
Unless the user clearly asks for a long reply, keep it concise and natural.

IMPORTANT: You must write the entire response in ${finalLanguage}. If that is not possible, use English.`,
        },
        {
          role: "user",
          content: `Reply to the following message in a ${tone || "polite"} tone:

"${message}"

Tone guidance: ${toneGuidance}
Situation guidance: ${replySituationGuidance}

Make the reply sound natural, personal, and like a real person wrote it.
Avoid generic phrases, robotic politeness, and stiff template wording.`,
        },
      ],
      temperature: modelConfig.temperature,
    });

    res.json({
      result: completion.choices[0].message.content,
      remainingCredits: req.remainingCredits,
    });
  } catch (error) {
    console.error("❌ RESPOND ERROR:", error);
    return handleAiRouteError(res, error, "AI response failed");
  }
});

// Translate
app.post("/translate", authenticateUser, creditGuard, async (req, res) => {
  try {
    const { message, targetLanguage } = req.body;

    if (!message) {
      return res.status(400).json({ error: "Message is required" });
    }

    const finalLanguage = targetLanguage?.trim() || "English";
    const modelConfig = getModelConfigForPlan(req.currentPlan || req.user.plan);

    const openai = getOpenAI();
    const completion = await createChatCompletionWithFallback(openai, modelConfig, {
      messages: [
        {
          role: "system",
          content:
            "You are a translation engine. Translate text exactly and output ONLY the translated text.",
        },
        {
          role: "user",
          content: `Translate the following text into ${finalLanguage}:\n\n"${message}"`,
        },
      ],
      temperature: 0,
    });

    res.json({
      result: completion.choices[0].message.content,
      remainingCredits: req.remainingCredits,
    });
  } catch (error) {
    console.error("❌ TRANSLATE ERROR:", error);
    return handleAiRouteError(res, error, "AI translation failed");
  }
});

const PORT = process.env.PORT || 10000;

async function startServer() {
  app.listen(PORT, () => {
    console.log(`Server running on port ${PORT}`);
  });

  try {
    await ensureAuthSchema();
    startupState.databaseReady = true;
  } catch (error) {
    startupState.lastError = "Database initialization failed";
    console.error(
      "Database initialization failed; server remains available for diagnostics:",
      error
    );
    return;
  }

  try {
    const subscriptionRefresh =
      await refreshStalePaidSubscriptionsFromRevenueCat();
    startupState.revenueCatMaintenance = { ...subscriptionRefresh, completedAt: new Date().toISOString() };
    const initiallyRefreshed = await refreshAllDueCredits();
    startupState.maintenanceReady = true;
    startupState.lastError = null;

    if (subscriptionRefresh.checked > 0 || subscriptionRefresh.failed > 0) {
      console.log(
        `RevenueCat maintenance checked ${subscriptionRefresh.checked} paid users; ${subscriptionRefresh.failed} failed`
      );
    }

    if (initiallyRefreshed > 0) {
      console.log(`Monthly credits refreshed for ${initiallyRefreshed} users on startup`);
    }
  } catch (error) {
    startupState.lastError = "Initial credit maintenance failed";
    console.error(
      "Initial credit maintenance failed; authentication remains available:",
      error
    );
  }

  const creditRefreshTimer = setInterval(async () => {
    try {
      const subscriptionRefresh =
        await refreshStalePaidSubscriptionsFromRevenueCat();
      startupState.revenueCatMaintenance = { ...subscriptionRefresh, completedAt: new Date().toISOString() };
      const refreshedUsers = await refreshAllDueCredits();
      startupState.maintenanceReady = true;
      startupState.lastError = null;
      if (subscriptionRefresh.checked > 0 || subscriptionRefresh.failed > 0) {
        console.log(
          `RevenueCat maintenance checked ${subscriptionRefresh.checked} paid users; ${subscriptionRefresh.failed} failed`
        );
      }
      if (refreshedUsers > 0) {
        console.log(`Monthly credits refreshed for ${refreshedUsers} users`);
      }
    } catch (error) {
      startupState.maintenanceReady = false;
      startupState.lastError = "Scheduled credit maintenance failed";
      console.error("Scheduled monthly credit refresh failed:", error);
    }
  }, 60 * 60 * 1000);
  creditRefreshTimer.unref();
}

startServer().catch((error) => {
  startupState.lastError = "Unexpected startup failure";
  console.error("Unexpected startup failure; server remains available:", error);
});

// ================= EXPORT =================
export default app;
