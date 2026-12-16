import SiteAds from "../../models/SiteAds.js";

async function getOrCreate() {
  let doc = await SiteAds.findOne({});
  if (!doc) doc = await SiteAds.create({});
  return doc;
}

const plain = (doc) => {
  const o = doc.toObject();
  // The website popup was removed: always report it off, even if an old save left it on.
  const modal = o.modal ? { ...o.modal, enabled: false } : o.modal;
  return { topBar: o.topBar, modal, updatedAt: o.updatedAt };
};

export async function getSiteAds() {
  return plain(await getOrCreate());
}

/** Public view: only what the website needs to render. */
export async function getPublicSiteAds() {
  const { topBar, modal, updatedAt } = await getSiteAds();
  return {
    topBar: topBar?.enabled ? topBar : null,
    modal: modal?.enabled ? modal : null,
    updatedAt,
  };
}

export async function updateSiteAds(body) {
  const doc = await getOrCreate();
  for (const key of ["topBar", "modal"]) {
    if (body[key]) {
      doc[key] = { ...(doc[key]?.toObject?.() || {}), ...body[key] };
    }
  }
  await doc.save();
  return plain(doc);
}
