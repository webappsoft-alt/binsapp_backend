import nodemailer from "nodemailer";

/**
 * One shared SMTP connection pool for the whole backend process.
 * Before this, three modules each opened their own pool to the same mailbox,
 * and the mail server answered "421 Too many concurrent SMTP connections".
 * Temporary SMTP errors (4xx, dropped connections) are retried with backoff.
 */
const baseTransport = nodemailer.createTransport({
  host: process.env.SMTP_HOST || "mail.binsapp.ai",
  port: Number(process.env.SMTP_PORT) || 587,
  secure: false,
  pool: true,
  maxConnections: 1,
  maxMessages: 100,
  rateDelta: 1000,
  rateLimit: 2,
  connectionTimeout: 20000,
  greetingTimeout: 15000,
  socketTimeout: 30000,
  auth: {
    user: process.env.SMTP_USER || "info@binsapp.ai",
    pass: process.env.SMTP_PASS || "I7;jnC3s&,q-",
  },
});

const RETRY_DELAYS_MS = [2000, 6000, 15000];

function isTemporary(err) {
  const code = Number(err?.responseCode);
  if (code >= 400 && code < 500) return true;
  return ["ECONNECTION", "ETIMEDOUT", "ESOCKET", "ECONNRESET"].includes(err?.code);
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

async function sendWithRetry(mailOptions) {
  let lastErr;
  for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt += 1) {
    try {
      return await baseTransport.sendMail(mailOptions);
    } catch (err) {
      lastErr = err;
      if (!isTemporary(err) || attempt === RETRY_DELAYS_MS.length) break;
      await wait(RETRY_DELAYS_MS[attempt]);
    }
  }
  throw lastErr;
}

/** Drop-in for a nodemailer transporter: promise or callback style. */
export const mailTransport = {
  sendMail(mailOptions, callback) {
    const p = sendWithRetry(mailOptions);
    if (typeof callback === "function") {
      p.then((info) => callback(null, info), (err) => callback(err));
      return undefined;
    }
    return p;
  },
};

export default mailTransport;
