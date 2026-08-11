const express = require("express");
const { getConfig } = require("../services/store");
const { handleTuskFeedback } = require("../services/queue");

const router = express.Router();

router.post("/feedbackTask", async (req, res) => {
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
});

function decideAccess(settings, kind, name) {
  const denied = settings?.[kind]?.denied || [];
  const allowed = settings?.[kind]?.allowed || [];
  if (denied.map(String).includes(String(name))) return false;
  if (allowed.length) return allowed.map(String).includes(String(name));
  return settings?.defaultAllowAccess === true;
}

router.post("/applyTrafficCtlArea", async (req, res) => {
  const { areaName, type } = req.body || {};
  if (!areaName || ![1, 2].includes(Number(type))) {
    return res.status(400).json({ code: 400, msg: "areaName and type (1 or 2) are required" });
  }
  const config = await getConfig();
  const allowed = Number(type) === 2 || decideAccess(config.tuskCallbacks, "trafficAreas", areaName);
  console.log(`[TUSK] traffic area=${areaName} type=${type} allowed=${allowed}`);
  return res.status(allowed ? 200 : 409).json({
    code: allowed ? 200 : 400,
    msg: allowed ? "success" : "traffic area access denied",
  });
});

router.post("/applyDeviceArea", async (req, res) => {
  const { deviceName, type } = req.body || {};
  if (!deviceName || ![1, 2].includes(Number(type))) {
    return res.status(400).json({ code: 400, msg: "deviceName and type (1 or 2) are required" });
  }
  const config = await getConfig();
  const allowed = Number(type) === 2 || decideAccess(config.tuskCallbacks, "deviceAreas", deviceName);
  console.log(`[TUSK] device area=${deviceName} type=${type} allowed=${allowed}`);
  return res.status(allowed ? 200 : 409).json({
    code: allowed ? 200 : 400,
    msg: allowed ? "success" : "device area access denied",
  });
});

module.exports = router;
