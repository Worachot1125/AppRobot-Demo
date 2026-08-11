const express = require("express");
const { getConfig, saveConfig, getHistory } = require("../services/store");
const { normalizeRcsType } = require("../services/rcs");
const {
  cancelQueuedOrder,
  cancelRunningOrder,
  continueRunningOrder,
  dispatchOrderImmediate,
  getQueueSnapshot,
  handleTuskFeedback,
} = require("../services/queue");

const router = express.Router();

function findRobot(config, robotId) {
  return (config.robots || []).find((robot) => String(robot.id) === String(robotId));
}

function findRcs(config, robot) {
  return (config.rcs || []).find((item) => String(item.id) === String(robot?.rcsId));
}

function getRobotSpots(config, robotId) {
  return (config.spots || []).flatMap((group) => group?.[robotId] || []);
}

function findRobotSpot(config, robotId, spotId) {
  return getRobotSpots(config, robotId).find(
    (spot) => String(spot.id) === String(spotId),
  );
}

function getLegacyItems(config, key) {
  return (config.pickupLocactions || []).flatMap((group) => group?.[key] || []);
}

function findBufferById(config, bufferId) {
  const buffers = [...getLegacyItems(config, "buffers"), ...(config.buffers || [])];
  return buffers.find((item) => String(item.id) === String(bufferId));
}

function findMachineById(config, machineId) {
  const machines = [...getLegacyItems(config, "machines"), ...(config.machines || [])];
  return machines.find((item) => String(item.id) === String(machineId));
}

function updateBufferStatus(config, bufferId, assignment) {
  const update = (items) =>
    (items || []).map((item) =>
      String(item.id) === String(bufferId) ? { ...item, assignment } : item,
    );
  config.buffers = update(config.buffers);
  config.pickupLocactions = (config.pickupLocactions || []).map((group) => ({
    ...group,
    ...(group.buffers ? { buffers: update(group.buffers) } : {}),
  }));
}

function makeOrderId() {
  return `${Date.now()}${Math.floor(Math.random() * 1e6)}`;
}

function orderPoint(spot) {
  return { id: spot.id, name: spot.name, rcsPosition: spot.rcsPosition };
}

function validateRcs(rcs, forcedType) {
  if (!rcs) throw Object.assign(new Error("RCS not found for robot"), { statusCode: 404 });
  if (!String(rcs.baseUrl || "").trim()) {
    throw Object.assign(new Error(`baseUrl is missing for RCS ${rcs.id}`), { statusCode: 400 });
  }
  if (forcedType && normalizeRcsType(rcs.type) !== forcedType) {
    throw Object.assign(
      new Error(`Robot is configured for ${normalizeRcsType(rcs.type)}, not ${forcedType}`),
      { statusCode: 409 },
    );
  }
}

async function createPointToPointOrder(req, res, forcedType) {
  try {
    const {
      robotId,
      pickupId,
      dropId,
      modelProcessType,
      modelProcessCode,
      delaySeconds,
      priority,
    } = req.body || {};
    if (!robotId) return res.status(400).json({ error: "Missing robotId" });
    if (!pickupId) return res.status(400).json({ error: "Missing pickupId" });
    if (!dropId) return res.status(400).json({ error: "Missing dropId" });
    if (String(pickupId) === String(dropId)) {
      return res.status(400).json({ error: "Pickup and Drop cannot be the same" });
    }

    const config = await getConfig();
    const robot = findRobot(config, robotId);
    if (!robot) return res.status(404).json({ error: "Robot not found" });
    const pickup = findRobotSpot(config, robot.id, pickupId);
    const drop = findRobotSpot(config, robot.id, dropId);
    if (!pickup) return res.status(404).json({ error: "Pickup not found for this robot" });
    if (!drop) return res.status(404).json({ error: "Drop not found for this robot" });
    if (!pickup.rcsPosition || !drop.rcsPosition) {
      return res.status(400).json({ error: "Pickup or Drop rcsPosition is missing" });
    }

    const rcs = findRcs(config, robot);
    validateRcs(rcs, forcedType);
    const order = {
      orderId: makeOrderId(),
      robotId: robot.id,
      robotName: robot.name,
      modelProcessType,
      modelProcessCode,
      priority,
      delaySeconds: Math.max(Number(delaySeconds) || 0, 0),
      pickup: orderPoint(pickup),
      drop: orderPoint(drop),
      createdAt: new Date().toISOString(),
    };

    console.log(
      `[Orders] dispatch type=${normalizeRcsType(rcs.type)} robot=${robot.id} orderId=${order.orderId}`,
    );
    const result = await dispatchOrderImmediate(order, {
      robot,
      rcs,
      rcsBaseUrl: rcs.baseUrl,
      startSpot: pickup,
      endSpot: drop,
    });
    const status = result.status || "QUEUED";
    return res.json({
      ok: true,
      orderId: order.orderId,
      status,
      data: { ...order, status },
      queue: getQueueSnapshot(robot.id),
    });
  } catch (error) {
    console.error("[Orders] create error:", error);
    return res.status(error.statusCode || 500).json({
      error: error.message || "Create order failed",
      ...(error.payload || {}),
    });
  }
}

async function createMachineDeliveryOrder(req, res) {
  try {
    const { robotId, bufferId, machineId } = req.body || {};
    const config = await getConfig();
    const robot = findRobot(config, robotId);
    if (!robot) return res.status(404).json({ error: "Robot not found" });
    const buffer = findBufferById(config, bufferId);
    const machine = findMachineById(config, machineId);
    if (!buffer) return res.status(404).json({ error: "Buffer not found" });
    if (!machine) return res.status(404).json({ error: "Machine not found" });
    if (!buffer.rcsPosition || !machine.rcsPosition) {
      return res.status(400).json({ error: "Buffer or machine rcsPosition is missing" });
    }
    const rcs = findRcs(config, robot);
    validateRcs(rcs);
    const order = {
      orderId: makeOrderId(),
      robotId: robot.id,
      robotName: robot.name,
      modelProcessType: "delivery",
      modelProcessCode: robot.modelProcessCode?.delivery,
      pickup: orderPoint(buffer),
      drop: orderPoint(machine),
      type: "MACHINE_DELIVERY",
      createdAt: new Date().toISOString(),
    };
    const result = await dispatchOrderImmediate(order, {
      robot,
      rcs,
      rcsBaseUrl: rcs.baseUrl,
      startSpot: buffer,
      endSpot: machine,
    });
    updateBufferStatus(config, buffer.id, { robotId: robot.id, orderId: order.orderId });
    await saveConfig(config);
    const status = result.status || "QUEUED";
    return res.json({
      ok: true,
      orderId: order.orderId,
      status,
      data: { ...order, status },
      queue: getQueueSnapshot(robot.id),
    });
  } catch (error) {
    return res.status(error.statusCode || 500).json({
      error: error.message || "Create machine delivery failed",
    });
  }
}

router.post("/", (req, res) =>
  req.body?.bufferId && req.body?.machineId
    ? createMachineDeliveryOrder(req, res)
    : createPointToPointOrder(req, res),
);
// Kept for old frontend/bookmarks. New clients should use POST /api/orders;
// the backend selects the protocol from rcs.type.
router.post("/tuskrobot", (req, res) => createPointToPointOrder(req, res, "tusk"));

router.post("/recall", async (req, res) => {
  try {
    const { robotId, bufferId, machineId } = req.body || {};
    if (!robotId) return res.status(400).json({ error: "Missing robotId" });
    if (!bufferId) return res.status(400).json({ error: "Missing bufferId" });
    if (!machineId) return res.status(400).json({ error: "Missing machineId" });
    const config = await getConfig();
    const robot = findRobot(config, robotId);
    if (!robot) return res.status(404).json({ error: "Robot not found" });
    const buffer = findBufferById(config, bufferId);
    const machine = findMachineById(config, machineId);
    if (!buffer) return res.status(404).json({ error: "Buffer not found" });
    if (!machine) return res.status(404).json({ error: "Machine not found" });
    if (!buffer.rcsPosition || !machine.rcsPosition) {
      return res.status(400).json({ error: "Buffer or machine rcsPosition is missing" });
    }
    const rcs = findRcs(config, robot);
    validateRcs(rcs);
    const order = {
      orderId: makeOrderId(),
      robotId: robot.id,
      robotName: robot.name,
      modelProcessType: "delivery",
      modelProcessCode: robot.modelProcessCode?.delivery,
      pickup: orderPoint(machine),
      drop: orderPoint(buffer),
      type: "RECALL",
      createdAt: new Date().toISOString(),
    };
    const result = await dispatchOrderImmediate(order, {
      robot,
      rcs,
      rcsBaseUrl: rcs.baseUrl,
      startSpot: machine,
      endSpot: buffer,
    });
    updateBufferStatus(config, buffer.id, { robotId: robot.id, orderId: order.orderId });
    await saveConfig(config);
    const status = result.status || "QUEUED";
    return res.json({
      ok: true,
      orderId: order.orderId,
      status,
      data: { ...order, status },
      queue: getQueueSnapshot(robot.id),
    });
  } catch (error) {
    return res.status(error.statusCode || 500).json({ error: error.message || "Create recall failed" });
  }
});

router.get("/machine-drop/options", async (_req, res) => {
  const config = await getConfig();
  res.json({
    machines: [...getLegacyItems(config, "machines"), ...(config.machines || [])],
    buffers: [...getLegacyItems(config, "buffers"), ...(config.buffers || [])],
  });
});

router.get("/history", async (req, res) => {
  const { status, q, fields } = req.query;
  const page = Math.max(Number(req.query.page) || 1, 1);
  const limit = Math.max(Number(req.query.limit) || 10, 1);
  let history = await getHistory();
  if (status && status !== "ALL") history = history.filter((item) => item.status === status);
  const searchFields = fields
    ? String(fields).split(",").map((field) => field.trim()).filter(Boolean)
    : ["orderId", "robotName", "pickup", "drop"];
  if (q && searchFields.length) {
    const query = String(q).trim().toLowerCase();
    history = history.filter((item) =>
      searchFields.some((field) => {
        const value =
          field === "pickup" || field === "drop" ? item[field]?.name : item[field];
        return String(value || "").toLowerCase().includes(query);
      }),
    );
  }
  history = [...history].sort(
    (a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0),
  );
  const totalItems = history.length;
  const totalPages = Math.max(Math.ceil(totalItems / limit), 1);
  const safePage = Math.min(page, totalPages);
  const items = history.slice((safePage - 1) * limit, safePage * limit);
  res.json({
    items,
    pagination: {
      page: safePage,
      limit,
      totalItems,
      totalPages,
      hasNextPage: safePage < totalPages,
      hasPreviousPage: safePage > 1,
    },
  });
});

async function feedbackTaskHandler(req, res) {
  const { taskId, deviceId, targetPoint } = req.body || {};
  if (!taskId || !deviceId || !targetPoint) {
    return res.status(400).json({ code: 400, msg: "taskId, deviceId and targetPoint are required" });
  }
  try {
    await handleTuskFeedback({ taskId, deviceId, targetPoint });
    return res.json({ code: 200, msg: "success" });
  } catch (error) {
    return res.status(error.statusCode || 500).json({
      code: error.statusCode || 500,
      msg: error.message || "feedbackTask failed",
    });
  }
}

router.post("/feedbackTask", feedbackTaskHandler);

router.post("/:orderId/continue", async (req, res) => {
  try {
    res.json(await continueRunningOrder(req.params.orderId));
  } catch (error) {
    res.status(error.statusCode || 500).json({ error: error.message, ...(error.payload || {}) });
  }
});

router.post("/:orderId/cancel", async (req, res) => {
  try {
    res.json(await cancelQueuedOrder(req.params.orderId));
  } catch (error) {
    res.status(error.statusCode || 500).json({ error: error.message, ...(error.payload || {}) });
  }
});

router.post("/:orderId/cancel-running", async (req, res) => {
  try {
    res.json(await cancelRunningOrder(req.params.orderId, Boolean(req.body?.releaseOnly)));
  } catch (error) {
    res.status(error.statusCode || 500).json({ error: error.message, ...(error.payload || {}) });
  }
});

module.exports = router;
module.exports.feedbackTaskHandler = feedbackTaskHandler;
