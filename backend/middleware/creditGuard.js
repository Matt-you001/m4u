import { reserveCredits, SUBSCRIPTION_VERIFICATION_PENDING } from "../lib/credits.js";

export const creditGuard = async (req, res, next) => {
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
        error: "Out of credits",
        upgradeRequired: true,
      });
    }

    req.currentPlan = reservation.plan;
    req.remainingCredits = reservation.remainingCredits;

    next();
  } catch (err) {
    console.error("Credit guard error:", err);
    res.status(500).json({ error: "Credit system failure" });
  }
};
