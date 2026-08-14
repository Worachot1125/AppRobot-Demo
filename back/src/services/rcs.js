const axios = require("axios");

const HTTP_TIMEOUT_MS = 10000;

function normalizeBaseUrl(baseUrl) {
  return String(baseUrl || "").trim().replace(/\/+$/, "");
}

function normalizeRcsType(value) {
  const type = String(value || "irayple").trim().toLowerCase();
  return type === "tusk" || type === "lothar" || type === "tuskrobot"
    ? "tusk"
    : "irayple";
}

function assertBaseUrl(baseUrl) {
  const normalized = normalizeBaseUrl(baseUrl);
  if (!normalized) {
    const error = new Error("RCS baseUrl is not configured");
    error.statusCode = 400;
    throw error;
  }
  return normalized;
}

async function postJson(baseUrl, path, payload) {
  const url = `${assertBaseUrl(baseUrl)}${path}`;
  console.log(`[RCS] POST ${url}`);
  console.log("[RCS] BODY:", JSON.stringify(payload, null, 2));
  const response = await axios.post(url, payload, {
    headers: { "Content-Type": "application/json" },
    timeout: HTTP_TIMEOUT_MS,
  });
  console.log("[RCS] RESPONSE:", JSON.stringify(response.data, null, 2));
  return response.data;
}

async function getJson(baseUrl, path, params) {
  const url = `${assertBaseUrl(baseUrl)}${path}`;
  const response = await axios.get(url, {
    params,
    timeout: HTTP_TIMEOUT_MS,
  });
  return response.data;
}

// IRAYPLE ICS/RCS
function sendTaskOrder(baseUrl, payload) {
  return postJson(baseUrl, "/ics/taskOrder/addTask", payload);
}

function getTaskOrderStatus(baseUrl, orderId) {
  return postJson(baseUrl, "/ics/out/task/getTaskOrderStatus", { orderId });
}

function cancelTask(baseUrl, tasks) {
  return postJson(baseUrl, "/ics/out/task/cancelTask", tasks);
}

function getStockStatus(baseUrl, payload) {
  return postJson(baseUrl, "/ics/out/getStockStatus", payload);
}

function getTopologyList(baseUrl, areaId) {
  return postJson(baseUrl, "/ics/out/topologyList", {
    areaId: Number(areaId),
  });
}

function enableForbiddenZone(baseUrl, matterArea, enabled) {
  return postJson(baseUrl, "/ics/out/enableForbiddenZone", {
    indBind: enabled ? 1 : 0,
    matterArea,
  });
}

async function getDeviceListByArea(baseUrl, areaId, deviceCode) {
  const body = { areaId: String(areaId), deviceType: 0 };
  if (deviceCode) body.deviceCode = deviceCode;
  return postJson(baseUrl, "/ics/out/device/list/deviceInfo", body);
}

function matchesDevice(device, keys) {
  const candidates = [device?.deviceCode, device?.deviceName]
    .map((value) => String(value || ""))
    .filter(Boolean);
  return keys.some((key) =>
    candidates.some((candidate) => candidate === key || candidate.includes(key)),
  );
}

async function getDeviceStatusFromAllAreas(baseUrl, deviceKeys, areaIds) {
  const ids = Array.isArray(areaIds) && areaIds.length ? areaIds : ["0", "1", "2"];
  const keys = (Array.isArray(deviceKeys) ? deviceKeys : [deviceKeys])
    .map((value) => String(value || "").trim())
    .filter(Boolean);

  for (const areaId of ids) {
    try {
      for (const key of keys) {
        const result = await getDeviceListByArea(baseUrl, areaId, key);
        if (Number(result?.code) === 1000 && Array.isArray(result.data)) {
          const device = result.data.find((item) => matchesDevice(item, keys));
          if (device) return { ...result, data: device, areaId };
        }
      }

      const result = await getDeviceListByArea(baseUrl, areaId);
      if (Number(result?.code) === 1000 && Array.isArray(result.data)) {
        const device = result.data.find((item) => matchesDevice(item, keys));
        if (device) return { ...result, data: device, areaId };
      }
    } catch (error) {
      console.warn(`[IRAYPLE] Unable to query area ${areaId}: ${error.message}`);
    }
  }

  return { code: 1001, data: null, desc: "Device not found in any area" };
}

// TUSK Lothar 4.13 HTTP API
function sendTaskOrderTuskrobot(baseUrl, payload) {
  return postJson(baseUrl, "/rpc/createTask", payload);
}

function continueTuskTask(baseUrl, taskId) {
  return postJson(baseUrl, "/rpc/continueTask", { taskId: String(taskId) });
}

function cancelTuskTask(baseUrl, taskId) {
  return postJson(baseUrl, "/rpc/cancelTask", { taskId: String(taskId) });
}

function getTuskOnlineRobots(baseUrl) {
  return getJson(baseUrl, "/rpc/getOnlineRobot");
}

function getTuskMapInfo(baseUrl, mapName) {
  return getJson(baseUrl, "/rpc/getMapInfo", mapName ? { mapName } : undefined);
}

function getTuskAlarms(baseUrl) {
  return getJson(baseUrl, "/rpc/getAlarms");
}

function getTuskMapStorage(baseUrl, filters = {}) {
  return postJson(baseUrl, "/rpc/getMapStorage", filters);
}

function buildIraypleTaskPayload({ config, order, robot, startSpot, endSpot }) {
  const configuredCode = robot?.modelProcessCode?.[order.modelProcessType];
  const modelProcessCode =
    order.modelProcessCode || configuredCode || Object.values(robot?.modelProcessCode || {})[0];
  if (!modelProcessCode) throw new Error(`modelProcessCode is missing for robot ${robot?.id}`);

  return {
    modelProcessCode,
    priority: Number(order.priority) || 6,
    fromSystem: config.fromSystem || "TSC",
    orderId: String(order.orderId),
    taskOrderDetail: [
      {
        taskPath: `${startSpot.rcsPosition},${endSpot.rcsPosition}`,
        deviceNum: String(robot.deviceNum || ""),
      },
    ],
  };
}

function buildTuskTaskPayload({ order, robot, startSpot, endSpot }) {
  const configuredCode = robot?.modelProcessCode?.[order.modelProcessType];
  const configId =
    order.modelProcessCode || configuredCode || Object.values(robot?.modelProcessCode || {})[0];
  const payload = {
    taskId: String(order.orderId),
    targets: [String(startSpot.rcsPosition), String(endSpot.rcsPosition)],
  };

  if (configId) payload.configId = String(configId);
  const priority = Number(order.priority);
  if (Number.isInteger(priority) && priority >= 1 && priority <= 9) {
    payload.priority = priority;
  }
  return payload;
}

// Exact agvStat meanings from TUSK Lothar 4.13. Do not collapse these values:
// callers may need the mechanism/fault detail for diagnosis.
const TUSK_AGV_STAT_DETAIL = {
  0: "FREE",
  1: "RUN",
  2: "LINEAR_MOTION",
  3: "ROTATE",
  4: "ARC",
  5: "ADJUSTMENT",
  6: "PARKING",
  7: "EXTENSION_FORK",
  8: "FURCATION",
  9: "SYNC_EXIT",
  10: "SYNC_ENTRY",
  11: "LIFT",
  12: "DEVOLUTION",
  13: "CHARGE",
  14: "CONNECT_CHARGING_STATION",
  15: "STOP_CHARGING",
  16: "STOP_IN_CASE_OF_OBSTACLE",
  17: "REMOTE_CONTROL",
  18: "BACK_SIDE_OBSTACLE_STOP",
  19: "LEFT_SIDE_OBSTACLE_STOP",
  20: "RIGHT_SIDE_OBSTACLE_STOP",
  21: "SLAM_WAIT_FOR_RESET_CONFIRM",
  22: "IDENTIFY_PALLET_CODE",
  23: "ROBOT_PAUSE",
  24: "LOW_POWER_MODE",
  25: "LIFT_RECOVERY_IN_PROGRESS",
  26: "FORK_ARM_RECOVERY_IN_PROGRESS",
  128: "ABNORMAL_STATE",
  129: "EMERGENCY_STOP_TRIGGERED",
  130: "COLLISION_ALARM_TRIGGERED",
  131: "WARNING",
  132: "MECHANISM_ALARM_UNABLE_TO_MOVE",
  133: "WAITING_FOR_RESET",
  134: "LIFTING_MECHANISM_NOT_READY",
  135: "FORK_MECHANISM_NOT_READY",
  136: "FORKLIFT_NOT_READY",
  137: "PIN_MECHANISM_NOT_READY",
  144: "PALLET_PICKUP_FORK_ARM_DIFFERENCE",
  145: "PALLET_LIFTING_WITHOUT_LOWERING",
  146: "PALLET_REMOVAL_CASTERS_NOT_LOWERED",
  147: "PALLET_POSITION_OFFSET",
  148: "TRAY_NOT_DETECTED_FOR_PICKUP",
  149: "PALLET_NOT_MOVED_OUT",
  150: "PALLET_CODE_DETECTION_ERROR",
  151: "READ_DOCK_CONNECTION_LOST",
  152: "DRIVE_ERROR",
  153: "SLAM_LASER_ERROR",
  154: "PALLET_LASER_0_ERROR",
  155: "PALLET_LASER_1_ERROR",
  156: "NAVIGATION_INITIALIZATION_FAILURE",
  157: "SLAM_LOCALIZATION_FAILURE",
  158: "UNRECOGNIZED_GEO_CODE",
  159: "SENSE_LIBRARY_ERROR",
  160: "GEO_CODE_LOST",
  161: "FORK_ARM_RETRACTION_FAILURE",
  162: "FORK_ARM_LOCKOUT_FAILURE",
  163: "CASTER_RETRACTION_FAILURE",
  164: "CASTER_LOWERING_FAILURE",
  165: "GEO_CODE_MISLABELING",
  166: "FORK_ARM_THROWN_OUT",
  167: "SYNCHRONIZATION_DISTANCE_ERROR",
  168: "SYNCHRONIZED_FORK_ARM_STALLING",
  169: "SYNCHRONIZED_FORK_ARM_STALLING",
  170: "SYNCHRONIZED_WITHDRAWAL_FORK_ARM_GAP",
  171: "PALLET_LOST",
  172: "LEFT_FORK_ARM_COLLISION",
  173: "RIGHT_FORK_ARM_COLLISION",
};

function getTuskStatusGroup(agvStat, offline) {
  if (offline) return "OFFLINE";
  if (agvStat >= 128) return "ALARM";
  if (agvStat === 0 || agvStat === 15) return "FREE";
  if ([13, 14].includes(agvStat)) return "CHARGING";
  if ([16, 18, 19, 20].includes(agvStat)) return "OBSTACLE_STOP";
  if (agvStat === 17) return "REMOTE_CONTROL";
  if (agvStat === 21) return "WAIT_CONFIRMATION";
  if (agvStat === 23) return "PAUSED";
  if (agvStat === 24) return "LOW_POWER";
  if ([25, 26].includes(agvStat)) return "RECOVERING";
  return "RUNNING";
}

function normalizeTuskRobotStatus(device) {
  const agvStat = Number(device?.agvStat);
  const offline = device?.offline === true || Number(device?.offline) === 1;
  const statusGroup = getTuskStatusGroup(agvStat, offline);
  const statusDetail = TUSK_AGV_STAT_DETAIL[agvStat] || `UNKNOWN_${agvStat}`;
  return {
    deviceNum: String(device?.id || ""),
    agvStatus: statusGroup,
    agvStatusDetail: statusDetail,
    agvStatusCode: agvStat,
    battery: device?.soc == null ? null : Number(device.soc),
    charging: [13, 14].includes(agvStat),
    devicePosition:
      device?.x == null || device?.y == null ? null : `${device.x}, ${device.y}`,
    mapId: device?.z ?? null,
    heading: device?.theta ?? null,
    cargo: device?.cargo ?? null,
    manualControl: device?.offPlat === true || Number(device?.offPlat) === 1,
    offline,
    agvStat,
    state: statusDetail,
  };
}

async function getTuskRobotStatus(baseUrl, deviceKeys) {
  const keys = (Array.isArray(deviceKeys) ? deviceKeys : [deviceKeys])
    .map((value) => String(value || "").trim())
    .filter(Boolean);
  const result = await getTuskOnlineRobots(baseUrl);
  if (Number(result?.code) !== 200) {
    return { code: Number(result?.code) || 500, data: null, desc: result?.msg || "TUSK request failed" };
  }
  const robots = Array.isArray(result.data) ? result.data : [];
  const device = robots.find((item) => keys.includes(String(item?.id || "")));
  if (!device) return { code: 404, data: null, desc: "TUSK robot not found" };
  return { code: 200, data: normalizeTuskRobotStatus(device), raw: device };
}

module.exports = {
  normalizeBaseUrl,
  normalizeRcsType,
  buildIraypleTaskPayload,
  buildTuskTaskPayload,
  TUSK_AGV_STAT_DETAIL,
  getTuskStatusGroup,
  normalizeTuskRobotStatus,
  sendTaskOrder,
  getTaskOrderStatus,
  cancelTask,
  getStockStatus,
  getTopologyList,
  enableForbiddenZone,
  getDeviceListByArea,
  getDeviceStatusFromAllAreas,
  sendTaskOrderTuskrobot,
  continueTuskTask,
  cancelTuskTask,
  getTuskOnlineRobots,
  getTuskRobotStatus,
  getTuskMapInfo,
  getTuskAlarms,
  getTuskMapStorage,
};
