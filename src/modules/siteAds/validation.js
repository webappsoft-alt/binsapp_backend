import Joi from "joi";

// Internal paths ("/expo") or absolute http(s) URLs.
const link = Joi.string()
  .trim()
  .allow("")
  .max(500)
  .pattern(/^(\/(?!\/)|https?:\/\/)/, "internal path or http(s) URL");

export const siteAdsSchema = Joi.object({
  topBar: Joi.object({
    enabled: Joi.boolean(),
    badge: Joi.string().trim().allow("").max(30),
    text: Joi.string().trim().allow("").max(200),
    linkLabel: Joi.string().trim().allow("").max(40),
    linkUrl: link,
    theme: Joi.string().valid("lime", "dark", "brand"),
  }),
  modal: Joi.object({
    enabled: Joi.boolean(),
    eyebrow: Joi.string().trim().allow("").max(40),
    title: Joi.string().trim().allow("").max(120),
    body: Joi.string().trim().allow("").max(600),
    imageUrl: Joi.string().trim().allow("").max(1000).uri({ scheme: ["http", "https"] }),
    ctaLabel: Joi.string().trim().allow("").max(40),
    ctaUrl: link,
    delaySeconds: Joi.number().min(0).max(60),
    hideOnPaths: Joi.array().items(Joi.string().trim().pattern(/^\//)).max(30),
  }),
}).min(1);
