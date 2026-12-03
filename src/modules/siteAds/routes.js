import express from "express";
import { authenticate, admin } from "../../middlewares/auth.js";
import { validate } from "../../middlewares/validate.js";
import { siteAdsSchema } from "./validation.js";
import { getAdmin, getPublic, update } from "./controller.js";

const router = express.Router();

router.get("/", getPublic);
router.get("/admin", authenticate, admin, getAdmin);
router.put("/admin", authenticate, admin, validate(siteAdsSchema), update);

export default router;
