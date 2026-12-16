import "dotenv/config";
export const API = "http://localhost:1200/api";
export async function call(method, path, token, body) {
  const r = await fetch(API + path, { method, headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
  let j; try { j = await r.json(); } catch { j = null; }
  return { status: r.status, body: j };
}
export async function login(phone) {
  const s = await call("POST", "/auth/send-otp", null, { phone });
  const tok = s.body?.data?.token || s.body?.token || s.body?.data?.otpToken;
  if (!tok) throw new Error("send-otp " + JSON.stringify(s).slice(0, 300));
  const v = await call("POST", "/auth/verify-otp", null, { code: "1234", token: tok });
  const d = v.body?.data || v.body;
  const access = d?.accessToken || d?.token || d?.tokens?.accessToken || d?.access_token;
  if (!access) throw new Error("verify-otp " + JSON.stringify(v).slice(0, 400));
  return { access, user: d?.user || d };
}
