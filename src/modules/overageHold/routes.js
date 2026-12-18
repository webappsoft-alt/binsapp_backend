import express from "express";
import Joi from "joi";
import { authenticate, admin } from "../../middlewares/auth.js";
import { validate } from "../../middlewares/validate.js";
import { HOLD_SIZE_KEYS } from "../../models/OverageHoldConfig.js";
import {
  getHoldConfig,
  updateHoldConfig,
  quoteHold,
  createWalletOverageHoldIntent,
  createFixHoldIntent,
  confirmFixHold,
} from "../../utils/overageHold.js";
import {
  startBalancePayment,
  confirmBalancePayment,
  adminBalanceAction,
} from "../../utils/overageBalance.js";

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

// Wallet-paid dumpster rental: create the separate card authorization the
// customer confirms at checkout. Amount comes from the server-side quote.
const walletIntentSchema = Joi.object({
  size: Joi.alternatives(Joi.string().max(40), Joi.number()).required(),
  category: Joi.string().allow("").max(120).default(""),
  subCategory: Joi.string().allow("").max(120).default(""),
});

router.post("/wallet-intent", authenticate, validate(walletIntentSchema), async (req, res, next) => {
  try {
    const { size, category, subCategory } = req.body;
    const data = await createWalletOverageHoldIntent(req.user._id, {
      size: String(size),
      category,
      subCategory,
    });
    res.status(200).json({ success: true, message: "Overage hold", data });
  } catch (error) {
    next(error);
  }
});

// Customer "Fix now": renew the overage hold on-session (new card or 3D
// Secure) after an automatic renewal failed. Owner of the order only.
const orderIdParam = Joi.object({ orderId: Joi.string().hex().length(24).required() });
const fixConfirmSchema = Joi.object({ paymentId: Joi.string().pattern(/^pi_/).max(255).required() });

router.post("/:orderId/fix", authenticate, async (req, res, next) => {
  try {
    const { error } = orderIdParam.validate(req.params);
    if (error) return res.status(400).json({ success: false, message: "Invalid order id" });
    const data = await createFixHoldIntent(req.user._id, req.params.orderId);
    res.status(200).json({ success: true, message: "Card hold", data });
  } catch (err) {
    next(err);
  }
});

router.post("/:orderId/fix/confirm", authenticate, validate(fixConfirmSchema), async (req, res, next) => {
  try {
    const { error } = orderIdParam.validate(req.params);
    if (error) return res.status(400).json({ success: false, message: "Invalid order id" });
    const data = await confirmFixHold(req.user._id, req.params.orderId, req.body.paymentId);
    res.status(200).json({ success: true, message: "Card hold updated", data });
  } catch (err) {
    next(err);
  }
});

// Extra weight balance after a failed collection (utils/overageBalance.js).
// Customer "Pay balance": saved card (paymentMethodId) or new card (Stripe form).
const balanceStartSchema = Joi.object({ paymentMethodId: Joi.string().pattern(/^pm_/).max(255).allow(null, "") });
const balanceConfirmSchema = Joi.object({ paymentId: Joi.string().pattern(/^pi_/).max(255).required() });
const balanceAdminSchema = Joi.object({
  action: Joi.string().valid("retry", "mark_paid", "waive").required(),
  note: Joi.string().allow("").max(500),
});

router.post("/:orderId/balance", authenticate, validate(balanceStartSchema), async (req, res, next) => {
  try {
    const { error } = orderIdParam.validate(req.params);
    if (error) return res.status(400).json({ success: false, message: "Invalid order id" });
    const data = await startBalancePayment(req.user._id, req.params.orderId, {
      paymentMethodId: req.body?.paymentMethodId || null,
    });
    res.status(200).json({ success: true, message: data.paid ? "Balance paid" : "Payment started", data });
  } catch (err) {
    next(err);
  }
});

router.post("/:orderId/balance/confirm", authenticate, validate(balanceConfirmSchema), async (req, res, next) => {
  try {
    const { error } = orderIdParam.validate(req.params);
    if (error) return res.status(400).json({ success: false, message: "Invalid order id" });
    const data = await confirmBalancePayment(req.user._id, req.params.orderId, req.body.paymentId);
    res.status(200).json({ success: true, message: "Balance paid", data });
  } catch (err) {
    next(err);
  }
});

router.post("/admin/:orderId/balance", authenticate, admin, validate(balanceAdminSchema), async (req, res, next) => {
  try {
    const { error } = orderIdParam.validate(req.params);
    if (error) return res.status(400).json({ success: false, message: "Invalid order id" });
    const data = await adminBalanceAction(req.user._id, req.params.orderId, req.body);
    const msg = { retry: "Card charged", mark_paid: "Marked as paid", waive: "Balance waived" }[req.body.action];
    res.status(200).json({ success: true, message: msg, data });
  } catch (err) {
    next(err);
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
