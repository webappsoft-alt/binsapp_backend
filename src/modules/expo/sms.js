import ExpoConfig from "../../models/ExpoConfig.js";
import SmsLog from "../../models/SmsLog.js";
import logger from "../../config/logger.js";
import { sendSMS } from "../../utils/sendSMS.js";
import { normalizePhone } from "../../utils/phone.js";

/**
 * Expo text messages to visitors / exhibitors about their own registration
 * or booking (only when they gave a phone number). On/off: ExpoConfig.sms.visitorEnabled.
 * Team texts go through the platform-wide Admin SMS alerts (modules/admin/smsAlerts.js).
 *
 * Every message is saved in SMS Logs (type "expo_alert", metadata.source "expo").
 * Never throws: a text must not break a registration or a payment.
 */

const MAX_LEN = 320;

/**
 * North American 555-0100…555-0199 numbers are reserved for fiction and can
 * never reach a real phone. We log them as "mocked" without calling Twilio,
 * so the flow can be tested end to end without sending a real text.
 */
const isFictionalNumber = (e164) => /^\+1\d{3}55501\d{2}$/.test(e164);

export function smsSettings(cfg) {
  const s = cfg?.sms || {};
  return {
    visitorEnabled: s.visitorEnabled !== false,
  };
}

async function loadSettings() {
  const cfg = await ExpoConfig.findOne({ key: "default" }).select("sms").lean();
  return smsSettings(cfg);
}

const clip = (text) => {
  const t = String(text || "").replace(/\s+/g, " ").trim();
  return t.length > MAX_LEN ? `${t.slice(0, MAX_LEN - 1)}…` : t;
};

async function deliver({ to, body, kind, refId, role }) {
  const phone = normalizePhone(to);
  if (!phone || !body) return { sent: false };
  const metadata = { source: "expo", kind, refId: String(refId || ""), role };
  if (isFictionalNumber(phone)) {
    await SmsLog.create({ to: phone, body, type: "expo_alert", metadata, status: "mocked" }).catch(() => {});
    logger.info(`[EXPO SMS MOCK] To: ${phone} | ${body}`);
    return { sent: true, mocked: true };
  }
  const res = await sendSMS({ to: phone, body, type: "expo_alert", metadata });
  if (!res?.success) logger.warn("expo.sms_failed", { kind, refId, error: res?.error || res?.message });
  return { sent: Boolean(res?.success) };
}

/** Text the visitor / exhibitor about their own registration or booking. */
export async function smsCustomer({ phone, body, kind, refId }) {
  try {
    if (!phone) return { sent: false };
    const s = await loadSettings();
    if (!s.visitorEnabled) return { sent: false };
    return await deliver({ to: phone, body: clip(body), kind, refId, role: "customer" });
  } catch (err) {
    logger.warn("expo.sms_customer_failed", { kind, refId, message: err?.message });
    return { sent: false };
  }
}

/** Admin: turn visitor / exhibitor texts on or off. */
export async function setSmsSettings({ visitorEnabled } = {}) {
  if (typeof visitorEnabled === "boolean") {
    await ExpoConfig.updateOne({ key: "default" }, { $set: { "sms.visitorEnabled": visitorEnabled } }, { upsert: true });
  }
  return loadSettings();
}
