import "dotenv/config";
import mongoose from "mongoose";
await mongoose.connect(process.env.MONGODB_URI);
const db = mongoose.connection.db;
const phones = ["+923403538631","+923240044897","+923164128898","+923117384180","+923394013218","+1234567890","+923003388990","+923003388991","+13123654789","+923270060485","+13105550115","+13105550116","+13123987457","+13123987456","+923001234567"];
const users = await db.collection("users").find({ phone: { $in: phones } }).project({ name:1, phone:1, role:1, type:1, status:1, cus_id:1, savedCardIds:1, location:1, isDeleted:1 }).toArray();
for (const u of users) {
  const bins = await db.collection("dustbins").countDocuments({ $or:[{owner:u._id},{userId:u._id},{user:u._id},{renterId:u._id}] });
  const ordersC = await db.collection("orders").countDocuments({ $or:[{senderId:u._id},{userId:u._id},{rentee:u._id}] });
  const ordersR = await db.collection("orders").countDocuments({ $or:[{renterId:u._id},{receiverId:u._id},{renter:u._id}] });
  console.log(u.phone, u.role, u.type, u.status, (u.name||'').slice(0,20), 'cus:'+(u.cus_id?'y':'n'), 'bins', bins, 'oC', ordersC, 'oR', ordersR, JSON.stringify(u.location?.coordinates||''));
}
const one = await db.collection("orders").find({}).sort({createdAt:-1}).limit(1).toArray();
console.log(Object.keys(one[0]||{}).join(','));
const d = await db.collection("dustbins").find({}).limit(1).toArray();
console.log(Object.keys(d[0]||{}).join(','));
await mongoose.disconnect();
