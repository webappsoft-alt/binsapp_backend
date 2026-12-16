/**
 * Master switch for everything that goes out through Twilio (SMS alerts, OTP codes).
 *
 *   TWILIO_ENABLED=0   -> nothing is sent (use this on a local machine)
 *   TWILIO_ENABLED=1   -> sent as normal
 *   not in .env        -> sent as normal (so the live server keeps working)
 *
 * While off:
 *  - sendSMS() saves the message in SmsLog with status "mocked" instead of sending it.
 *  - Login / sign-up OTP is not sent; the code is 1234 for every phone number.
 */
const OFF_VALUES = new Set(["0", "false", "off", "no"]);

export function isTwilioEnabled() {
  const raw = process.env.TWILIO_ENABLED;
  if (raw === undefined || raw === null || String(raw).trim() === "") return true;
  return !OFF_VALUES.has(String(raw).trim().toLowerCase());
}
