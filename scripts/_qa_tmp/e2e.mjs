// QA end-to-end (local backend, Stripe TEST mode). Temporary: delete after QA.
import { createRequire } from "module";
import fs from "fs";
import Stripe from "stripe";
import { login, call } from "./lib.mjs";
const require = createRequire("E:/Office-project/bins-dumpster/frontend/package.json");
const { io } = require("socket.io-client");
const stripe = new Stripe(process.env.STRIPE_SECRET_KEY);

const STATE = new URL("./state.json", import.meta.url);
const state = fs.existsSync(STATE) ? JSON.parse(fs.readFileSync(STATE, "utf8")) : { orders: [], assigns: [], cards: {} };
const save = () => fs.writeFileSync(STATE, JSON.stringify(state, null, 2));
const results = [];
const check = (ok, name, detail = "") => {
  results.push({ ok, name, detail });
  console.log(ok ? "PASS" : "FAIL", "|", name, detail ? "| " + String(detail).slice(0, 300) : "");
};
const short = (o) => JSON.stringify(o)?.slice(0, 300);

const CUSTOMER = "+13105550115"; // Jhone Deo (test)
const OWNER = "+923117384180"; // Abuzar Dumpster (test owner, verified 40yd in Faisalabad)
const DRIVER_PHONE = process.env.QA_DRIVER_PHONE || "+15005550006";
const DUMBSTER_40 = "6749c191d35fc34208d6cb7a";
const LOC = { type: "Point", coordinates: [73.1039, 31.4004] };

function sock(token) {
  return new Promise((resolve, reject) => {
    const s = io("http://localhost:1200", { path: "/socket.io/", transports: ["websocket"], auth: { token }, query: { token } });
    s.on("connect", () => resolve(s));
    s.on("connect_error", (e) => reject(e));
    setTimeout(() => reject(new Error("socket timeout")), 15000);
  });
}
const emit = (s, ev, payload, ms = 60000) =>
  new Promise((resolve) => {
    const t = setTimeout(() => resolve({ timeout: true }), ms);
    s.emit(ev, payload, (res) => { clearTimeout(t); resolve(res); });
  });

async function addCard(token, pm) {
  const setup = await call("POST", "/payment/cards/setup", token);
  const si = setup.body?.data?.setupIntentId;
  if (!si) return { error: short(setup) };
  try {
    const done = await stripe.setupIntents.confirm(si, { payment_method: pm });
    return { pmId: done.payment_method, status: done.status };
  } catch (e) {
    return { error: e.message };
  }
}

async function holdFor(token, amount, pmId) {
  const r = await call("POST", "/payment", token, { amount, captureMethod: "manual", type: "hold" });
  const d = r.body?.data || r.body;
  const piId = d?.paymentIntentId || d?.paymentIntent?.id || d?.id || (d?.paymentIntent && String(d.paymentIntent).split("_secret")[0]) || (d?.clientSecret && d.clientSecret.split("_secret")[0]);
  if (!piId) return { error: short(r) };
  try {
    const pi = await stripe.paymentIntents.confirm(piId, { payment_method: pmId, return_url: "http://localhost:3000" });
    return { piId, status: pi.status, amount: pi.amount };
  } catch (e) {
    return { piId, error: e.message };
  }
}

const today = new Date(Date.now() + 2 * 86400000);
const iso = (d) => d.toISOString().slice(0, 10);
function orderPayload(paymentId, price) {
  const end = new Date(today.getTime() + 7 * 86400000);
  return {
    start_date: iso(today), end_date: iso(end), price, amount: price, location: LOC,
    address: "QA TEST ORDER - Faisalabad (please ignore)", num_days: 7, quantity: 1, additionalTons: 0,
    time: "9:00 AM - 12:00 PM", materialInformation: "QA test", category: "Household", subCategory: "",
    placementLocation: "Driveway", driveaway: false, cancelation: false, insurance_protection: 0, driveway_insurance: 0,
    paymentId, payment_type: "stripe", dumbsterId: DUMBSTER_40,
  };
}
const orderIdOf = (r) => r?.data?._id || r?.order?._id || r?.data?.order?._id || r?.requestId || r?.data?.requestId || r?.orderId || r?.data?.orderId;

const phase = process.argv[2] || "all";

const C = await login(CUSTOMER);
const O = await login(OWNER);
check(Boolean(C.access && O.access), "Login customer + owner with OTP 1234");

// ---------- CARDS ----------
if (phase === "all" || phase === "cards") {
  const c0 = await call("GET", "/payment/cards", C.access);
  check(c0.status === 200, "GET my cards (fresh test customer)", short(c0.body?.data || c0.body));
  for (const [key, pm] of [["visa", "pm_card_visa"], ["master", "pm_card_mastercard"], ["declineAfterAttach", "pm_card_visa_chargeDeclined"], ["amex", "pm_card_amex"]]) {
    if (state.cards[key]) continue;
    const r = await addCard(C.access, pm);
    check(Boolean(r.pmId), `Add card ${key} via SetupIntent`, r.error || r.status);
    if (r.pmId) state.cards[key] = r.pmId;
    save();
  }
  const declined = await addCard(C.access, "pm_card_chargeDeclined");
  check(Boolean(declined.error), "Declined card is refused at save", declined.error || "was saved!");
  const c1 = await call("GET", "/payment/cards", C.access);
  const list = c1.body?.data?.cards || [];
  check(list.length >= 4, "Card list shows all saved cards", list.map((c) => `${c.brand}-${c.last4}`).join(","));
  const p1 = await call("PUT", "/payment/cards/preferences", C.access, { paymentCardId: state.cards.visa, holdCardId: state.cards.master });
  const d1 = p1.body?.data;
  check(d1?.paymentCardId === state.cards.visa && d1?.holdCardId === state.cards.master, "Set payment card = Visa, hold card = Mastercard", short({ p: d1?.paymentCardId, h: d1?.holdCardId, st: p1.status }));
  const flags = (d1?.cards || []).map((c) => `${c.last4}:${c.isPaymentCard ? "P" : ""}${c.isHoldCard ? "H" : ""}`).join(" ");
  check(/4242:P/.test(flags) && /4444:H/.test(flags), "Card flags show payment/hold", flags);
  const cus = await stripe.customers.retrieve((await call("GET", "/payment/cards", C.access)).body?.data?.cards?.[0] ? (await stripe.paymentMethods.retrieve(state.cards.visa)).customer : "");
  check(cus?.invoice_settings?.default_payment_method === state.cards.visa && cus?.metadata?.bins_hold_card === state.cards.master, "Stripe customer synced (default = payment card, metadata hold card)", short({ def: cus?.invoice_settings?.default_payment_method, hold: cus?.metadata?.bins_hold_card }));
  const same = await call("PUT", "/payment/cards/preferences", C.access, { sameCard: true });
  check(same.body?.data?.holdCardId === state.cards.visa, "Same card for hold works", same.body?.data?.holdCardId);
  const bad = await call("PUT", "/payment/cards/preferences", C.access, { holdCardId: "pm_doesnotexist" });
  check(bad.status === 400, "Unknown card id refused", bad.status + " " + bad.body?.message);
  const rm = await call("DELETE", `/payment/cards/${state.cards.amex}`, C.access);
  const afterRm = (rm.body?.data?.cards || []).some((c) => c.id === state.cards.amex);
  check(rm.status === 200 && !afterRm, "Remove card (Amex)", rm.status);
  if (!afterRm) delete state.cards.amex;
  // put back to separate cards for order tests
  await call("PUT", "/payment/cards/preferences", C.access, { paymentCardId: state.cards.visa, holdCardId: state.cards.master });
  save();
}

// ---------- ORDERS ----------
async function book(label, pmId, price = 650) {
  const h = await holdFor(C.access, price, pmId);
  check(h.status === "requires_capture", `[${label}] booking hold placed on card`, h.error || `${h.status} $${(h.amount || 0) / 100}`);
  if (h.status !== "requires_capture") return null;
  const cs = await sock(C.access);
  const r = await emit(cs, "send-request-rentee", orderPayload(h.piId, price));
  cs.disconnect();
  const oid = orderIdOf(r);
  check(r?.success !== false && Boolean(oid), `[${label}] send-request-rentee creates order`, oid || short(r));
  if (oid) { state.orders.push({ id: String(oid), pi: h.piId, label }); save(); }
  return oid ? { oid: String(oid), pi: h.piId } : null;
}
async function ownerAccept(oid) {
  const os = await sock(O.access);
  const r = await emit(os, "update-request-renter", { requestId: oid, status: "accepted", price: 650 });
  os.disconnect();
  return r;
}
async function orderDoc(oid) {
  const r = await call("GET", `/order/rentee/order/${oid}`, C.access);
  return r.body?.data?.order || r.body?.data || r.body;
}

if (phase === "all" || phase === "orders") {
  // Declined card at checkout
  const bad = await holdFor(C.access, 650, state.cards.declineAfterAttach);
  check(Boolean(bad.error), "Checkout with a card that declines: hold refused, no order", bad.error || bad.status);
  if (bad.piId) await stripe.paymentIntents.cancel(bad.piId).catch(() => {});

  // Order A: full happy path
  const A = await book("A", state.cards.visa);
  if (A) {
    const acc = await ownerAccept(A.oid);
    check(acc?.success !== false && !acc?.timeout, "[A] owner accepts", short(acc));
    const doc = await orderDoc(A.oid);
    const oh = doc?.overageHold;
    check(doc?.status === "accepted", "[A] order status accepted", doc?.status);
    check(oh?.status === "active" && oh?.paymentMethodId === state.cards.master, "[A] overage hold placed on the HOLD card (Mastercard)", short(oh));
    state.A = { ...A, overagePi: oh?.paymentId || oh?.paymentIntentId }; save();
  }

  // Order B: customer cancels while pending -> base hold released
  const B = await book("B", state.cards.visa);
  if (B) {
    const cs = await sock(C.access);
    const r = await emit(cs, "cancel-order-rentee", { orderId: B.oid });
    cs.disconnect();
    check(r?.success !== false, "[B] customer cancels pending order", short(r));
    const pi = await stripe.paymentIntents.retrieve(B.pi);
    check(pi.status === "canceled", "[B] booking hold released after cancel", pi.status);
  }

  // Order C: hold card declines at owner accept
  await call("PUT", "/payment/cards/preferences", C.access, { holdCardId: state.cards.declineAfterAttach });
  const Cc = await book("C", state.cards.visa);
  if (Cc) {
    const acc = await ownerAccept(Cc.oid);
    const doc = await orderDoc(Cc.oid);
    check(doc?.status !== "accepted" || doc?.overageHold?.status !== "active", "[C] hold card declines: accept blocked / no active overage hold", short({ ack: acc, status: doc?.status, oh: doc?.overageHold?.status }));
    state.C = { ...Cc, ack: acc, status: doc?.status, oh: doc?.overageHold }; save();
  }
  await call("PUT", "/payment/cards/preferences", C.access, { holdCardId: state.cards.master });
}

// ---------- DRIVER (order A) ----------
if ((phase === "all" || phase === "driver") && state.A) {
  const A = state.A;
  const ca = await call("POST", "/assignOrder/createAssignOrder", O.access, { subUserDetail: { phone: DRIVER_PHONE, name: "QA Driver" }, orderId: A.oid });
  const link = ca.body?.data?._id;
  check(ca.status === 200 && Boolean(link), "Owner assigns hired driver (SMS link created)", link || short(ca.body));
  if (link) {
    state.assigns.push(link); state.driverLink = `http://localhost:3000/assign-driver/${link}`; save();
    const ex = await call("GET", `/assignOrder/getAssignOrder/${link}`, null);
    const st = ex.body?.data?.token || ex.body?.token;
    check(Boolean(st), "Driver link exchanges for a session token", st ? "ok" : short(ex.body));
    if (st) {
      state.driverSession = st; save();
      const list = await call("GET", "/assignOrder/getAssignOrderList?page=1&limit=10&status=all", st);
      const rows = list.body?.data?.assignOrderList || list.body?.assignOrderList || list.body?.data || [];
      check(list.status === 200 && Array.isArray(rows) && rows.length > 0, "Driver sees assigned job list", `${list.status} rows=${rows.length}`);
      if (phase === "driver" && process.argv[3] !== "act") { /* UI test will do actions */ }
      else {
        const row = rows[0] || {};
        const ids = { orderId: A.oid, assignOrderId: row.assignRowId || row._id };
        const w = await call("POST", "/assignOrder/updateOnItsWay", st, { fcmtoken: "", ...ids });
        check(w.status === 200, "Driver: On my way", w.status + " " + w.body?.message);
        const d1 = await orderDoc(A.oid);
        check(Boolean(d1?.onway), "Customer sees order on the way", String(d1?.onway));
        const dr = await call("POST", "/assignOrder/dropoffOrder", st, { dropoffimage: "https://placehold.co/600x400.jpg", ...ids });
        check(dr.status === 200, "Driver: drop-off with photo", dr.status + " " + dr.body?.message);
        const d2 = await orderDoc(A.oid);
        check(Boolean(d2?.dropoffimage), "Customer sees drop-off photo", d2?.dropoffimage);
      }
    }
  }
}

// ---------- COMPLETE (order A) ----------
if ((phase === "all" || phase === "complete") && state.A) {
  const A = state.A;
  const cs = await sock(C.access);
  const rp = await emit(cs, "ready-to-pickup", { orderId: A.oid });
  cs.disconnect();
  check(rp?.success !== false, "Customer: Ready to pickup (after drop-off)", short(rp));
  const os = await sock(O.access);
  const noChoice = await emit(os, "update-order-renter", { orderId: A.oid, status: "completed" });
  check(noChoice?.success === false, "Complete without overage choice is refused", noChoice?.message);
  const done = await emit(os, "update-order-renter", { orderId: A.oid, status: "completed", completion: { mode: process.argv[3] === "overage" ? "overage" : "no_overage", actualWeight: 9, scaleSlipImage: "https://placehold.co/600x800.jpg" } });
  os.disconnect();
  check(done?.success !== false, "Owner completes order", short(done));
  const base = await stripe.paymentIntents.retrieve(A.pi);
  check(base.status === "succeeded", "Booking hold captured on completion", `${base.status} $${base.amount_received / 100}`);
  const doc = await orderDoc(A.oid);
  check(doc?.status === "completed", "Order status completed", doc?.status);
  check(["released", "captured", "charged", "settled"].includes(doc?.overageHold?.status), "Overage hold settled", short(doc?.overageHold));
}

console.log("\nSUMMARY", results.filter((r) => r.ok).length, "pass /", results.filter((r) => !r.ok).length, "fail");
process.exit(0);
