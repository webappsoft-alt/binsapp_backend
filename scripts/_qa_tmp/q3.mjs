import "dotenv/config";
import mongoose from "mongoose";
await mongoose.connect(process.env.MONGODB_URI);
const db = mongoose.connection.db;
const o = await db.collection("users").findOne({ phone: "+923117384180" }, { projection: { name:1, status:1, role:1, type:1, location:1 } });
console.log(JSON.stringify(o));
const bins = await db.collection("dustbins").find({ user: o._id, verify: true }).toArray();
const agg = {};
for (const b of bins) { const k = String(b.dumbster)+' '+b.status+' '+JSON.stringify(b.location?.coordinates)+' r'+b.radius; agg[k]=(agg[k]||0)+1; }
for (const [k,v] of Object.entries(agg)) { const d = await db.collection("dumbsters").findOne({ _id: new mongoose.Types.ObjectId(k.split(' ')[0]) }); console.log(v,'x',k, d?.size, d?.price, d?.service_type||'', d?.status||''); }
const recent = await db.collection("orders").find({ to_id: o._id }).sort({createdAt:-1}).limit(3).project({status:1,price:1,address:1,createdAt:1,paymentId:1,payment_type:1}).toArray();
console.log(JSON.stringify(recent));
await mongoose.disconnect();
