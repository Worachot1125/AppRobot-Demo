const express = require("express");
const { getConfig, getHistory } = require("../services/store");
const {
  normalizeBaseUrl,
  normalizeRcsType,
  getDeviceStatusFromAllAreas,
  getTuskRobotStatus,
  getTuskAlarms,
} = require("../services/rcs");
const { processRobotQueue } = require("../services/queue");

const router = express.Router();
const IRAYPLE_STATUS = {
  0: "OFFLINE",
  1: "FREE",
  2: "ALARM",
  3: "INITIALIZING",
  4: "RUNNING",
  5: "CHARGING",
  7: "UPGRADING",
};
const ACTIVE_ORDER_STATUSES = new Set([
  "QUEUED",
  "DELAYING",
  "SENDING",
  "RUNNING",
  "ISSUED",
  "WAIT_CONFIRMATION",
  "SUCCESS",
]);
const tuskStatusCache = new Map();

function normalizeIraypleDevice(result) {
  const device = result.data;
  return {
    deviceNum: device.deviceCode || device.deviceName,
    agvStatus: IRAYPLE_STATUS[device.deviceStatus] || device.state || "UNKNOWN",
    battery: device.battery == null ? null : Number(device.battery),
    charging:
      Number(device.deviceStatus) === 5 ||
      String(device.state || "").toLowerCase().includes("charging"),
    areaId: result.areaId,
    devicePosition: device.devicePosition || null,
    state: device.state || null,
  };
}

async function loadDeviceStatus(rcs, robot) {
  const type = normalizeRcsType(rcs.type);
  const keys = [robot.deviceNum, robot.name, robot.id];
  if (type === "tusk") {
    const cacheKey = `${rcs.id}:${robot.id}`;
    const cached = tuskStatusCache.get(cacheKey);
    if (cached && Date.now() - cached.createdAt < 5000) return cached.value;
    const result = await getTuskRobotStatus(rcs.baseUrl, keys);
    if (Number(result.code) !== 200 || !result.data) {
      return { error: result.desc || "TUSK robot not found" };
    }
    const status = { ...result.data };
    if (Number(status.agvStat) >= 128) {
      try {
        const alarms = await getTuskAlarms(rcs.baseUrl);
        status.alarms = Number(alarms?.code) === 200 ? alarms.data || [] : [];
      } catch (error) {
        status.alarmError = error.message;
      }
    }
    tuskStatusCache.set(cacheKey, { createdAt: Date.now(), value: status });
    return status;
  }

  const areaIds = Array.isArray(rcs.areaIds) && rcs.areaIds.length ? rcs.areaIds : [0, 1, 2];
  const result = await getDeviceStatusFromAllAreas(rcs.baseUrl, keys, areaIds);
  return Number(result.code) === 1000 && result.data
    ? normalizeIraypleDevice(result)
    : { error: result.desc || "Device not found in any area" };
}

router.get("/:robotId", async (req, res) => {
  const { robotId } = req.params;
  const config = await getConfig();
  const robot = (config.robots || []).find((item) => String(item.id) === String(robotId));
  if (!robot) return res.status(404).json({ error: "Robot not found" });
  const rcs = (config.rcs || []).find((item) => String(item.id) === String(robot.rcsId));
  if (!rcs) return res.status(404).json({ error: "RCS not found" });

  try {
    await processRobotQueue(robotId);
  } catch (error) {
    console.error("[Status] queue resume error:", error);
  }

  let deviceStatus;
  try {
    deviceStatus = await loadDeviceStatus(rcs, robot);
  } catch (error) {
    const type = normalizeRcsType(rcs.type);
    const path = type === "tusk" ? "/rpc/getOnlineRobot" : "/ics/out/device/list/deviceInfo";
    deviceStatus = {
      error: error.response?.status
        ? `${error.message} (HTTP ${error.response.status})`
        : error.message,
      url: `${normalizeBaseUrl(rcs.baseUrl)}${path}`,
    };
  }

  const history = await getHistory();
  const robotHistory = history
    .filter((item) => String(item.robotId) === String(robotId))
    .sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0));
  const latest = robotHistory[0] || null;
  const now = Date.now();
  const tasks = [...robotHistory]
    .filter((item) => ACTIVE_ORDER_STATUSES.has(item.status))
    .sort((a, b) => new Date(a.createdAt || 0) - new Date(b.createdAt || 0))
    .map((item) => ({
      orderId: item.orderId,
      robotId: item.robotId,
      robotName: item.robotName,
      pickup: item.pickup,
      drop: item.drop,
      currentTarget: item.currentTarget || null,
      rcsType: item.rcsType || normalizeRcsType(rcs.type),
      status: item.status,
      statusWork:
        ["RUNNING", "SENDING", "ISSUED", "WAIT_CONFIRMATION"].includes(item.status)
          ? "delivering"
          : item.status === "DELAYING"
            ? "delay"
            : "queue",
      delaySeconds: Number(item.delaySeconds) || 0,
      delayStartedAt: item.delayStartedAt || null,
      delayUntil: item.delayUntil || null,
      remainingDelayMs:
        item.status === "DELAYING" && item.delayUntil
          ? Math.max(new Date(item.delayUntil).getTime() - now, 0)
          : 0,
      canCancel: ["QUEUED", "DELAYING"].includes(item.status),
      canCancelRunning: ["RUNNING", "SENDING", "ISSUED", "WAIT_CONFIRMATION"].includes(
        item.status,
      ),
      createdAt: item.createdAt,
      startedAt: item.startedAt,
      sentAt: item.sentAt,
    }));

  res.json({
    robot: { id: robot.id, name: robot.name, deviceNum: robot.deviceNum },
    rcs: { id: rcs.id, name: rcs.name, type: normalizeRcsType(rcs.type) },
    deviceStatus,
    latestOrder: latest,
    tasks,
  });
});

module.exports = router;
module.exports.loadDeviceStatus = loadDeviceStatus;
