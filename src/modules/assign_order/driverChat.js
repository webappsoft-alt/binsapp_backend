/**
 * Driver <-> provider chat (and BINS admin can read and reply).
 * Kept separate from the customer chat (Conversation/Message): drivers are
 * SubUserDetail records, not Users. Live updates go out as `driver-chat:message`
 * to `user_<operatorId>` and `user_<driverId>` (drivers join their own room).
 */
import mongoose from "mongoose";
import DriverChatMessage from "../../models/DriverChatMessage.js";
import { AssignOrder, SubUserDetail } from "../../models/AssignOrder.js";
import User from "../../models/User.js";
import { io } from "../../socket/socket.js";
import { chatStoragePath, deleteStorageFile } from "../../socket/chatDelete.js";
import logger from "../../config/logger.js";

const { isValidObjectId } = mongoose;
const PAGE = 50;

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.statusCode = status;
    this.status = status;
  }
}

const cleanText = (v) => String(v || "").trim().slice(0, 4000);

function toRow(m) {
  return {
    _id: m._id,
    from: m.from,
    content: m.isDeleted ? "" : m.content,
    type: m.type || "text",
    attachment: !m.isDeleted && m.attachment?.url ? m.attachment : null,
    isDeleted: Boolean(m.isDeleted),
    order: m.order || null,
    createdAt: m.createdAt,
    readByDriver: Boolean(m.readByDriver),
    readByOperator: Boolean(m.readByOperator),
    senderName: m.senderUser?.name || m.senderUser?.comp_name || null,
  };
}

function emit(msg) {
  try {
    if (!io) return;
    const payload = {
      operator: String(msg.operator),
      driver: String(msg.driver),
      message: toRow(msg),
    };
    io.to(`user_${msg.operator}`).emit("driver-chat:message", payload);
    io.to(`user_${msg.driver}`).emit("driver-chat:message", payload);
  } catch (err) {
    logger.warn("driverChat.emit_failed", { error: err?.message });
  }
}

async function listMessages(filter, before) {
  const q = { ...filter };
  if (before && !Number.isNaN(Date.parse(before))) q.createdAt = { $lt: new Date(before) };
  const rows = await DriverChatMessage.find(q)
    .sort({ createdAt: -1 })
    .limit(PAGE)
    .populate({ path: "senderUser", select: "name comp_name" })
    .lean();
  return { messages: rows.reverse().map(toRow), hasMore: rows.length >= PAGE };
}

/** A photo / document uploaded over the chat socket: must live in our storage bucket. */
function cleanAttachment(att) {
  if (!att || typeof att !== "object") return null;
  const url = String(att.url || "").slice(0, 2000);
  if (!url || !chatStoragePath(url)) throw new HttpError(400, "Invalid attachment");
  return {
    url,
    filename: String(att.filename || "file").slice(0, 200),
    mimetype: String(att.mimetype || "").slice(0, 120),
    size: Math.max(0, Number(att.size) || 0),
  };
}

async function createMessage({ operator, driver, from, senderUser = null, content, order = null, type = "text", attachment = null }) {
  const text = cleanText(content);
  const kind = ["image", "file"].includes(type) ? type : "text";
  const att = kind === "text" ? null : cleanAttachment(attachment);
  if (kind === "text" && !text) throw new HttpError(400, "Message cannot be empty");
  if (kind !== "text" && !att) throw new HttpError(400, "Attachment missing");
  const doc = await DriverChatMessage.create({
    operator,
    driver,
    from,
    senderUser,
    content: text,
    type: kind,
    ...(att ? { attachment: att } : {}),
    order: order && isValidObjectId(order) ? order : null,
    readByDriver: from === "driver",
    readByOperator: from === "operator",
  });
  const populated = await doc.populate({ path: "senderUser", select: "name comp_name" });
  emit(populated);
  return toRow(populated);
}

/** The sender removes one of their own messages; the file leaves storage too. */
async function deleteOwnMessage(filter, messageId) {
  if (!isValidObjectId(messageId)) throw new HttpError(400, "Invalid message");
  const msg = await DriverChatMessage.findOne({ _id: messageId, ...filter }).lean();
  if (!msg) throw new HttpError(404, "Message not found");
  if (!msg.isDeleted) {
    await DriverChatMessage.updateOne(
      { _id: msg._id },
      { $set: { isDeleted: true, deletedAt: new Date(), content: "" }, $unset: { attachment: 1 } },
    );
    if (msg.attachment?.url) deleteStorageFile(msg.attachment.url).catch(() => {});
  }
  const payload = { operator: String(msg.operator), driver: String(msg.driver), messageId: String(msg._id) };
  try {
    io?.to(`user_${msg.operator}`).emit("driver-chat:deleted", payload);
    io?.to(`user_${msg.driver}`).emit("driver-chat:deleted", payload);
  } catch (err) {
    logger.warn("driverChat.delete_emit_failed", { error: err?.message });
  }
  return payload;
}

/** Driver session: the provider who hired this driver. */
function driverOperatorId(req) {
  const id = req.user?.operator || req.assignBy;
  return id ? String(id._id || id) : null;
}

/** A driver belongs to an operator if it is theirs or they assigned it a job. */
async function assertOperatorOwnsDriver(operatorId, driverId) {
  if (!isValidObjectId(driverId)) throw new HttpError(400, "Invalid driver");
  const driver = await SubUserDetail.findById(driverId).select("operator name phone avatar status").lean();
  if (!driver) throw new HttpError(404, "Driver not found");
  if (String(driver.operator || "") === String(operatorId)) return driver;
  const assigned = await AssignOrder.exists({ subUserDetail: driverId, assignBy: operatorId });
  if (!assigned) throw new HttpError(403, "This driver is not on your team");
  return driver;
}

/** Thread summaries for one operator, or for all operators (admin). */
async function threadSummaries(match, unreadField) {
  const rows = await DriverChatMessage.aggregate([
    { $match: match },
    { $sort: { createdAt: -1 } },
    {
      $group: {
        _id: { operator: "$operator", driver: "$driver" },
        last: { $first: "$$ROOT" },
        unread: {
          $sum: {
            $cond: [
              { $and: [{ $eq: [`$${unreadField}`, false] }, { $eq: ["$from", "driver"] }] },
              1,
              0,
            ],
          },
        },
      },
    },
    { $sort: { "last.createdAt": -1 } },
    { $limit: 300 },
  ]);
  const driverIds = rows.map((r) => r._id.driver);
  const operatorIds = rows.map((r) => r._id.operator);
  const [drivers, operators] = await Promise.all([
    SubUserDetail.find({ _id: { $in: driverIds } }).select("name phone avatar status").lean(),
    User.find({ _id: { $in: operatorIds } }).select("name comp_name phone profilePicture").lean(),
  ]);
  const dMap = new Map(drivers.map((d) => [String(d._id), d]));
  const oMap = new Map(operators.map((o) => [String(o._id), o]));
  return rows.map((r) => {
    const d = dMap.get(String(r._id.driver)) || {};
    const o = oMap.get(String(r._id.operator)) || {};
    return {
      operator: {
        _id: r._id.operator,
        name: o.comp_name || o.name || "Provider",
        phone: o.phone || "",
        avatar: o.profilePicture || "",
      },
      driver: {
        _id: r._id.driver,
        name: d.name || d.phone || "Driver",
        phone: d.phone || "",
        avatar: d.avatar || "",
        status: d.status || "active",
      },
      lastMessage: toRow(r.last),
      unread: r.unread,
    };
  });
}

const wrap = (fn) => async (req, res, next) => {
  try {
    const data = await fn(req);
    res.status(200).json({ success: true, data });
  } catch (err) {
    if (err instanceof HttpError) {
      return res.status(err.statusCode).json({ success: false, message: err.message });
    }
    next(err);
  }
};

// ---------- Driver (subUser session) ----------

/** The driver's own profile + the provider who hired them. */
export const driverProfile = wrap(async (req) => {
  const d = req.user;
  const operatorId = driverOperatorId(req);
  const operator = operatorId
    ? await User.findById(operatorId).select("name comp_name phone email profilePicture").lean()
    : null;
  const [jobs, completed] = await Promise.all([
    AssignOrder.countDocuments({ subUserDetail: d._id }),
    AssignOrder.countDocuments({ subUserDetail: d._id, status: "completed" }),
  ]);
  return {
    driver: {
      _id: d._id,
      name: d.name || "",
      phone: d.phone || "",
      email: d.email || "",
      avatar: d.avatar || "",
      status: d.status,
      createdAt: d.createdAt,
    },
    operator: operator
      ? {
          _id: operator._id,
          name: operator.comp_name || operator.name || "",
          contactName: operator.comp_name ? operator.name || "" : "",
          phone: operator.phone || "",
          email: operator.email || "",
          avatar: operator.profilePicture || "",
        }
      : null,
    stats: { jobs, completed },
  };
});

export const driverGetMessages = wrap(async (req) => {
  const operator = driverOperatorId(req);
  if (!operator) throw new HttpError(404, "No provider linked to this driver");
  const out = await listMessages({ operator, driver: req.user._id }, req.query.before);
  const unread = await DriverChatMessage.updateMany(
    { operator, driver: req.user._id, readByDriver: false },
    { $set: { readByDriver: true } },
  );
  return { ...out, markedRead: unread.modifiedCount || 0 };
});

export const driverSendMessage = wrap(async (req) => {
  const operator = driverOperatorId(req);
  if (!operator) throw new HttpError(404, "No provider linked to this driver");
  return createMessage({
    operator,
    driver: req.user._id,
    from: "driver",
    content: req.body?.content,
    order: req.body?.order,
    type: req.body?.type,
    attachment: req.body?.attachment,
  });
});

export const driverDeleteMessage = wrap(async (req) => {
  const operator = driverOperatorId(req);
  if (!operator) throw new HttpError(404, "No provider linked to this driver");
  return deleteOwnMessage({ operator, driver: req.user._id, from: "driver" }, req.params.messageId);
});

export const driverUnreadCount = wrap(async (req) => {
  const operator = driverOperatorId(req);
  if (!operator) return { unread: 0 };
  const unread = await DriverChatMessage.countDocuments({
    operator,
    driver: req.user._id,
    readByDriver: false,
  });
  return { unread };
});

// ---------- Provider (authenticated User) ----------

export const operatorDriverThreads = wrap(async (req) => {
  const operatorId = req.user._id;
  const threads = await threadSummaries({ operator: new mongoose.Types.ObjectId(String(operatorId)) }, "readByOperator");
  // Team drivers with no messages yet, so the provider can start a chat.
  const known = new Set(threads.map((t) => String(t.driver._id)));
  const team = await SubUserDetail.find({ operator: operatorId })
    .select("name phone avatar status")
    .sort({ name: 1 })
    .limit(200)
    .lean();
  const idle = team
    .filter((d) => !known.has(String(d._id)))
    .map((d) => ({
      operator: { _id: operatorId },
      driver: { _id: d._id, name: d.name || d.phone || "Driver", phone: d.phone || "", avatar: d.avatar || "", status: d.status },
      lastMessage: null,
      unread: 0,
    }));
  return { threads: [...threads, ...idle] };
});

export const operatorGetMessages = wrap(async (req) => {
  const operator = req.user._id;
  const driver = await assertOperatorOwnsDriver(operator, req.params.driverId);
  const out = await listMessages({ operator, driver: req.params.driverId }, req.query.before);
  await DriverChatMessage.updateMany(
    { operator, driver: req.params.driverId, readByOperator: false },
    { $set: { readByOperator: true } },
  );
  return { ...out, driver: { _id: driver._id, name: driver.name || driver.phone, phone: driver.phone, avatar: driver.avatar || "" } };
});

export const operatorSendMessage = wrap(async (req) => {
  const operator = req.user._id;
  await assertOperatorOwnsDriver(operator, req.params.driverId);
  return createMessage({
    operator,
    driver: req.params.driverId,
    from: "operator",
    senderUser: req.user._id,
    content: req.body?.content,
    order: req.body?.order,
    type: req.body?.type,
    attachment: req.body?.attachment,
  });
});

export const operatorDeleteMessage = wrap(async (req) => {
  const operator = req.user._id;
  await assertOperatorOwnsDriver(operator, req.params.driverId);
  return deleteOwnMessage({ operator, driver: req.params.driverId, from: "operator" }, req.params.messageId);
});

// ---------- Admin ----------

export const adminDriverThreads = wrap(async () => {
  const threads = await threadSummaries({}, "readByOperator");
  return { threads };
});

export const adminGetDriverMessages = wrap(async (req) => {
  const { operatorId, driverId } = req.params;
  if (!isValidObjectId(operatorId) || !isValidObjectId(driverId)) throw new HttpError(400, "Invalid thread");
  return listMessages({ operator: operatorId, driver: driverId }, req.query.before);
});

export const adminSendDriverMessage = wrap(async (req) => {
  const { operatorId, driverId } = req.params;
  if (!isValidObjectId(operatorId) || !isValidObjectId(driverId)) throw new HttpError(400, "Invalid thread");
  const exists = await SubUserDetail.exists({ _id: driverId });
  if (!exists) throw new HttpError(404, "Driver not found");
  return createMessage({
    operator: operatorId,
    driver: driverId,
    from: "admin",
    senderUser: req.user._id,
    content: req.body?.content,
  });
});
