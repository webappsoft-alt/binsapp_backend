import Joi from "joi";

export const createSupportSchema = Joi.object({
  name: Joi.string().required(),
  email: Joi.string().email().required(),
  msg: Joi.string().required(),
  phone: Joi.string().allow("", null).optional(),
  category: Joi.string().valid("general", "account", "billing", "order").optional(),
});

export const securityReportSchema = Joi.object({
  ref: Joi.string().trim().max(64).required(),
  note: Joi.string().trim().max(1000).allow("", null).optional(),
});
