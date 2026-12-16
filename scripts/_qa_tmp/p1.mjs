import { login, call } from "./lib.mjs";
const c = await login("+13123987456"); console.log("customer ok", c.user?._id, c.user?.role);
const o = await login("+13123987457"); console.log("owner ok", o.user?._id, o.user?.role);
const cards = await call("GET", "/payment/cards", c.access); console.log("cards", cards.status, JSON.stringify(cards.body).slice(0, 600));
