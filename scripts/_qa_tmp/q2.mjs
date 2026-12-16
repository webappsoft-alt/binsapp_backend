import "dotenv/config";
import mongoose from "mongoose";
await mongoose.connect(process.env.MONGODB_URI);
const db = mongoose.connection.db;
const owner = new mongoose.Types.ObjectId("673c2382a1ece2ffe789b102");
const bins = await db.collection("dustbins").find({ user: owner }).toArray();
for (const b of bins) { const d = await db.collection("dumbsters").findOne({ _id: b.dumbster }); console.log(String(b._id), b.status, b.verify, b.type, b.quantity, b.radius, JSON.stringify(b.location?.coordinates), '->', String(b.dumbster), d?.size, d?.name, d?.price); }
const u = await db.collection("users").findOne({ phone: "+13105550115" }, { projection: { cus_id:1, cardPrefs:1, wallet:1, type:1, role:1, status:1 } }); console.log("jhone", JSON.stringify(u));
const o = await db.collection("users").findOne({ _id: owner }, { projection: { status:1, isOnline:1, online:1, stripeAccountId:1, accountId:1, account_id:1, connectAccountId:1 } }); console.log("owner", JSON.stringify(o));
console.log("overage cfg", JSON.stringify(await db.collection("overageholdconfigs").findOne({})));
await mongoose.disconnect();
