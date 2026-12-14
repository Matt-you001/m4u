import { pool } from "../db.js";
import { SUBSCRIPTION_VERIFICATION_PENDING } from "../lib/credits.js";
import { expireSubscriptionIfDue } from "../lib/planCredits.js";
import { refreshSubscriptionFromRevenueCatServer } from "../lib/subscriptionSync.js";

export const paidPlanGuard = async (req, res, next) => {
  try {
    try {
      await refreshSubscriptionFromRevenueCatServer(req.user.id, {
        onlyIfPaid: true,
      });
    } catch (error) {
      console.error("RevenueCat paid-access verification failed:", error);
    }

    await expireSubscriptionIfDue(req.user.id);

    const { rows } = await pool.query(
      `SELECT plan, subscription_expires_at FROM users WHERE id = $1`,
      [req.user.id]
    );

    if (!rows.length) {
      return res.status(401).json({ error: "User not found" });
    }

    const plan = String(rows[0].plan || "free").toLowerCase();

    if (plan !== "basic" && plan !== "premium") {
      return res.status(403).json({
        error: "Greeting cards are available to paid subscribers only.",
        upgradeRequired: true,
      });
    }

    if (!(rows[0].subscription_expires_at?.getTime() > Date.now())) {
      return res.status(503).json({ error: SUBSCRIPTION_VERIFICATION_PENDING });
    }

    req.currentPlan = plan;
    next();
  } catch (error) {
    console.error("Paid plan guard error:", error);
    res.status(500).json({ error: "Unable to verify subscription access" });
  }
};
