import express from "express";
import Joi from "joi";
import { authenticate, admin } from "../../middlewares/auth.js";
import { validate } from "../../middlewares/validate.js";
import {
  getTaxConfig,
  updateTaxConfig,
  TAX_CHARGE_TYPES,
  TAX_COLLECTORS,
  US_STATES,
} from "../../utils/tax.js";

const router = express.Router();

const stateSchema = Joi.object({
  enabled: Joi.boolean(),
  collector: Joi.string().valid(...TAX_COLLECTORS),
  charges: Joi.object(Object.fromEntries(TAX_CHARGE_TYPES.map((k) => [k, Joi.boolean()]))),
  note: Joi.string().allow("").max(500),
}).allow(null);

const configSchema = Joi.object({
  enabled: Joi.boolean(),
  states: Joi.object(Object.fromEntries(US_STATES.map((s) => [s, stateSchema]))),
});

// Admin → Tax settings (all off by default).
router.get("/admin", authenticate, admin, async (req, res, next) => {
  try {
    res.status(200).json({
      success: true,
      message: "Tax settings",
      data: { chargeTypes: TAX_CHARGE_TYPES, stateList: US_STATES, config: await getTaxConfig() },
    });
  } catch (error) {
    next(error);
  }
});

router.put("/admin", authenticate, admin, validate(configSchema), async (req, res, next) => {
  try {
    const cfg = await updateTaxConfig(req.body, req.user?._id || null);
    res.status(200).json({
      success: true,
      message: "Tax settings saved",
      data: { chargeTypes: TAX_CHARGE_TYPES, stateList: US_STATES, config: cfg },
    });
  } catch (error) {
    next(error);
  }
});

export default router;
