import express from "express";
import Joi from "joi";
import { authenticate, admin } from "../../middlewares/auth.js";
import { validate } from "../../middlewares/validate.js";
import { HOLD_SIZE_KEYS } from "../../models/OverageHoldConfig.js";
import { getHoldConfig, updateHoldConfig, quoteHold } from "../../utils/overageHold.js";

const router = express.Router();

const amount = Joi.number().min(0).max(5000);
const configSchema = Joi.object({
  enabled: Joi.boolean(),
  amounts: Joi.object(Object.fromEntries(HOLD_SIZE_KEYS.map((k) => [k, amount]))),
  heavyAmount: amount,
  defaultAmount: amount,
  reauthAfterDays: Joi.number().integer().min(1).max(6),
}).unknown(true);

// Public: hold amount shown in the checkout disclosure.
router.get("/quote", async (req, res, next) => {
  try {
    const { size = "", category = "", subCategory = "" } = req.query;
    res.status(200).json({
      success: true,
      message: "Overage hold quote",
      data: await quoteHold({ size, category, subCategory }),
    });
  } catch (error) {
    next(error);
  }
});

router.get("/admin", authenticate, admin, async (req, res, next) => {
  try {
    res.status(200).json({ success: true, message: "Overage hold settings", data: await getHoldConfig() });
  } catch (error) {
    next(error);
  }
});

router.put("/admin", authenticate, admin, validate(configSchema), async (req, res, next) => {
  try {
    res.status(200).json({ success: true, message: "Overage hold settings saved", data: await updateHoldConfig(req.body) });
  } catch (error) {
    next(error);
  }
});

export default router;
