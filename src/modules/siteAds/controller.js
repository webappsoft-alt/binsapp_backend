import { getPublicSiteAds, getSiteAds, updateSiteAds } from "./service.js";

export async function getPublic(req, res, next) {
  try {
    res.set("Cache-Control", "no-store");
    res.status(200).json({ success: true, message: "Site ads fetched", data: await getPublicSiteAds() });
  } catch (error) {
    next(error);
  }
}

export async function getAdmin(req, res, next) {
  try {
    res.status(200).json({ success: true, message: "Site ads fetched", data: await getSiteAds() });
  } catch (error) {
    next(error);
  }
}

export async function update(req, res, next) {
  try {
    res.status(200).json({ success: true, message: "Site ads updated", data: await updateSiteAds(req.body) });
  } catch (error) {
    next(error);
  }
}
