import { pool } from "../db.js";
import { refreshCreditsIfDue } from "./planCredits.js";
import { refreshSubscriptionFromRevenueCatServer } from "./subscriptionSync.js";

export const SUBSCRIPTION_VERIFICATION_PENDING =
  "We couldn't verify your subscription. Please try again shortly.";

export async function reserveCredits(userId, amount) {
  try {
    await refreshSubscriptionFromRevenueCatServer(userId, { onlyIfPaid: true });
  } catch (error) {
    console.error("RevenueCat credit verification failed:", error.message);
  }
  await refreshCreditsIfDue(userId);
  const client = await pool.connect();

  try {
    await client.query("BEGIN");
    const { rows } = await client.query(
      `SELECT plan, credits, extra_credits, subscription_expires_at
       FROM users
       WHERE id = $1
       FOR UPDATE`,
      [userId]
    );

    if (!rows.length) {
      await client.query("ROLLBACK");
      return { status: "missing" };
    }

    const user = rows[0];
    if (user.plan !== "free" && !(user.subscription_expires_at?.getTime() > Date.now())) {
      await client.query("ROLLBACK");
      return { status: "verification_pending" };
    }
    const planCredits = Math.max(0, Number(user.credits) || 0);
    const extraCredits = Math.max(0, Number(user.extra_credits) || 0);

    if (planCredits + extraCredits < amount) {
      await client.query("ROLLBACK");
      return { status: "insufficient" };
    }

    const planCreditsUsed = Math.min(planCredits, amount);
    const extraCreditsUsed = amount - planCreditsUsed;
    const nextPlanCredits = planCredits - planCreditsUsed;
    const nextExtraCredits = extraCredits - extraCreditsUsed;

    await client.query(
      `UPDATE users
       SET credits = $1, extra_credits = $2
       WHERE id = $3`,
      [nextPlanCredits, nextExtraCredits, userId]
    );
    await client.query("COMMIT");

    return {
      status: "reserved",
      plan: user.plan,
      planCreditsUsed,
      extraCreditsUsed,
      remainingCredits: nextPlanCredits + nextExtraCredits,
    };
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

export async function refundReservedCredits(userId, reservation) {
  if (!reservation || reservation.status !== "reserved") return;

  await pool.query(
    `UPDATE users
     SET credits = credits + $1,
         extra_credits = extra_credits + $2
     WHERE id = $3`,
    [reservation.planCreditsUsed, reservation.extraCreditsUsed, userId]
  );
}
