const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve(server.address().port));
  });
}

function close(server) {
  return new Promise((resolve) => server.close(resolve));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let raw = "";
    req.on("data", (chunk) => { raw += chunk; });
    req.on("end", () => {
      try { resolve(raw ? JSON.parse(raw) : {}); } catch (error) { reject(error); }
    });
    req.on("error", reject);
  });
}

async function requestJson(baseUrl, urlPath, options = {}) {
  const response = await fetch(`${baseUrl}${urlPath}`, {
    headers: { "Content-Type": "application/json", ...(options.headers || {}) },
    ...options,
  });
  return { status: response.status, body: await response.json() };
}

test("payload builders follow IRAYPLE and TUSK contracts", () => {
  const {
    buildIraypleTaskPayload,
    buildTuskTaskPayload,
    normalizeTuskRobotStatus,
  } = require("../src/services/rcs");
  const common = {
    order: { orderId: "TASK-1", modelProcessType: "delivery", modelProcessCode: "FPTask" },
    robot: { id: "e10", deviceNum: "8154", modelProcessCode: { delivery: "FPTask" } },
    startSpot: { rcsPosition: "A1-5" },
    endSpot: { rcsPosition: "B1-5" },
  };
  assert.deepEqual(buildTuskTaskPayload(common), {
    taskId: "TASK-1",
    targets: ["A1-5", "B1-5"],
    configId: "FPTask",
  });
  assert.deepEqual(buildIraypleTaskPayload({ ...common, config: { fromSystem: "TSC" } }), {
    modelProcessCode: "FPTask",
    priority: 6,
    fromSystem: "TSC",
    orderId: "TASK-1",
    taskOrderDetail: [{ taskPath: "A1-5,B1-5", deviceNum: "8154" }],
  });
  assert.deepEqual(
    (({ agvStatus, agvStatusDetail, agvStatusCode }) => ({
      agvStatus,
      agvStatusDetail,
      agvStatusCode,
    }))(normalizeTuskRobotStatus({ id: "8154", agvStat: 3, offline: false })),
    { agvStatus: "RUNNING", agvStatusDetail: "ROTATE", agvStatusCode: 3 },
  );
  assert.equal(normalizeTuskRobotStatus({ agvStat: 152 }).agvStatusDetail, "DRIVE_ERROR");
  assert.equal(normalizeTuskRobotStatus({ agvStat: 152 }).agvStatus, "ALARM");
});

test("E10 TUSK lifecycle: create, status, feedback completion, and cancel", async (t) => {
  const received = { creates: [], cancels: [], iraypleCreates: [] };
  const lothar = http.createServer(async (req, res) => {
    res.setHeader("Content-Type", "application/json");
    if (req.method === "POST" && req.url === "/rpc/createTask") {
      received.creates.push(await readBody(req));
      return res.end(JSON.stringify({ code: 200, msg: "success" }));
    }
    if (req.method === "POST" && req.url === "/rpc/cancelTask") {
      received.cancels.push(await readBody(req));
      return res.end(JSON.stringify({ code: 200, msg: "success" }));
    }
    if (req.method === "GET" && req.url === "/rpc/getOnlineRobot") {
      return res.end(JSON.stringify({
        code: 200,
        msg: "success",
        data: [{ id: "8154", x: 100, y: 200, z: 5, theta: 90000, cargo: 0, soc: 82, agvStat: 1, offline: false, offPlat: 0 }],
      }));
    }
    if (req.method === "POST" && req.url === "/ics/taskOrder/addTask") {
      received.iraypleCreates.push(await readBody(req));
      return res.end(JSON.stringify({ code: 1000, data: "accepted", desc: "success" }));
    }
    if (req.method === "POST" && req.url === "/ics/out/task/getTaskOrderStatus") {
      return res.end(JSON.stringify({ code: 1000, data: { status: 8, taskOrderDetail: [] }, desc: "success" }));
    }
    if (req.method === "POST" && req.url === "/ics/out/device/list/deviceInfo") {
      await readBody(req);
      return res.end(JSON.stringify({
        code: 1000,
        data: [{ deviceCode: "8899", deviceName: "C040", deviceStatus: 1, battery: 75, devicePosition: "R1" }],
        desc: "success",
      }));
    }
    res.statusCode = 404;
    res.end(JSON.stringify({ code: 404, msg: "not found" }));
  });
  const lotharPort = await listen(lothar);
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "robot100pro-test-"));
  process.env.DATA_DIR = dataDir;
  await fs.writeFile(path.join(dataDir, "history.json"), "[]", "utf8");
  await fs.writeFile(path.join(dataDir, "users.json"), JSON.stringify({ users: [] }), "utf8");
  await fs.writeFile(path.join(dataDir, "config.json"), JSON.stringify({
    sendEnabled: true,
    pollingIntervalMs: 20,
    statusRefreshIntervalMs: 5000,
    fromSystem: "TSC",
    rcs: [
      { id: "rcs-tusk", name: "TUSK", type: "tusk", baseUrl: `http://127.0.0.1:${lotharPort}` },
      { id: "rcs-1", name: "IRAYPLE", type: "irayple", baseUrl: `http://127.0.0.1:${lotharPort}`, areaIds: [24] },
    ],
    robots: [
      { id: "e10", name: "E10", deviceNum: "8154", rcsId: "rcs-tusk", modelProcessCode: { delivery: "FPTask" } },
      { id: "c040", name: "C040", deviceNum: "8899", rcsId: "rcs-1", modelProcessCode: { delivery: "CmoveShelf" } },
    ],
    spots: [{ e10: [
      { id: "pickup", name: "A1-5", rcsPosition: "A1-5" },
      { id: "drop", name: "B1-5", rcsPosition: "B1-5" },
    ], c040: [
      { id: "r1", name: "R1", rcsPosition: "R1" },
      { id: "p1", name: "P1", rcsPosition: "P1" },
    ] }],
    tuskCallbacks: { defaultAllowAccess: false },
  }, null, 2), "utf8");

  const app = require("../src/index");
  const api = http.createServer(app);
  const apiPort = await listen(api);
  const apiBase = `http://127.0.0.1:${apiPort}`;
  t.after(async () => {
    await close(api);
    await close(lothar);
    await fs.rm(dataDir, { recursive: true, force: true });
    delete process.env.DATA_DIR;
  });

  const create = await requestJson(apiBase, "/api/orders", {
    method: "POST",
    body: JSON.stringify({
      robotId: "e10",
      pickupId: "pickup",
      dropId: "drop",
      modelProcessType: "delivery",
      modelProcessCode: "FPTask",
    }),
  });
  assert.equal(create.status, 200);
  assert.equal(create.body.status, "RUNNING");
  assert.deepEqual(received.creates[0], {
    taskId: create.body.orderId,
    targets: ["A1-5", "B1-5"],
    configId: "FPTask",
  });

  const status = await requestJson(apiBase, "/api/status/e10");
  assert.equal(status.status, 200);
  assert.equal(status.body.rcs.type, "tusk");
  assert.equal(status.body.deviceStatus.deviceNum, "8154");
  assert.equal(status.body.deviceStatus.battery, 82);
  assert.equal(status.body.deviceStatus.agvStatus, "RUNNING");
  assert.equal(status.body.deviceStatus.agvStatusDetail, "RUN");
  assert.equal(status.body.deviceStatus.agvStatusCode, 1);

  const pickupFeedback = await requestJson(apiBase, "/feedbackTask", {
    method: "POST",
    body: JSON.stringify({ taskId: create.body.orderId, deviceId: "8154", targetPoint: "A1-5" }),
  });
  assert.deepEqual(pickupFeedback.body, { code: 200, msg: "success" });
  const dropFeedback = await requestJson(apiBase, "/feedbackTask", {
    method: "POST",
    body: JSON.stringify({ taskId: create.body.orderId, deviceId: "8154", targetPoint: "B1-5" }),
  });
  assert.deepEqual(dropFeedback.body, { code: 200, msg: "success" });

  const historyAfterFeedback = JSON.parse(await fs.readFile(path.join(dataDir, "history.json"), "utf8"));
  assert.equal(historyAfterFeedback[0].status, "COMPLETED");
  assert.equal(historyAfterFeedback[0].tuskFeedback.length, 2);

  const create2 = await requestJson(apiBase, "/api/orders", {
    method: "POST",
    body: JSON.stringify({ robotId: "e10", pickupId: "pickup", dropId: "drop", modelProcessType: "delivery" }),
  });
  assert.equal(create2.body.status, "RUNNING");
  const cancel = await requestJson(apiBase, `/api/orders/${create2.body.orderId}/cancel-running`, {
    method: "POST",
    body: JSON.stringify({ releaseOnly: false }),
  });
  assert.equal(cancel.status, 200);
  assert.equal(cancel.body.status, "CANCELLED");
  assert.deepEqual(received.cancels[0], { taskId: create2.body.orderId });

  const iraypleCreate = await requestJson(apiBase, "/api/orders", {
    method: "POST",
    body: JSON.stringify({ robotId: "c040", pickupId: "r1", dropId: "p1", modelProcessType: "delivery" }),
  });
  assert.equal(iraypleCreate.status, 200);
  assert.equal(iraypleCreate.body.status, "RUNNING");
  assert.deepEqual(received.iraypleCreates[0], {
    modelProcessCode: "CmoveShelf",
    priority: 6,
    fromSystem: "TSC",
    orderId: iraypleCreate.body.orderId,
    taskOrderDetail: [{ taskPath: "R1,P1", deviceNum: "8899" }],
  });
  await new Promise((resolve) => setTimeout(resolve, 600));
  const finalHistory = JSON.parse(await fs.readFile(path.join(dataDir, "history.json"), "utf8"));
  assert.equal(finalHistory.find((item) => item.orderId === iraypleCreate.body.orderId).status, "COMPLETED");
  const iraypleStatus = await requestJson(apiBase, "/api/status/c040");
  assert.equal(iraypleStatus.body.rcs.type, "irayple");
  assert.equal(iraypleStatus.body.deviceStatus.deviceNum, "8899");
  assert.equal(iraypleStatus.body.deviceStatus.agvStatus, "FREE");

  // Old versions stored SUCCESS as soon as addTask returned code 1000. It means
  // accepted/issued, so the new queue must resume polling instead of hiding it.
  const legacyHistory = JSON.parse(await fs.readFile(path.join(dataDir, "history.json"), "utf8"));
  const legacyOrder = legacyHistory.find((item) => item.orderId === iraypleCreate.body.orderId);
  legacyOrder.status = "SUCCESS";
  legacyOrder.finishedAt = new Date().toISOString();
  await fs.writeFile(path.join(dataDir, "history.json"), JSON.stringify(legacyHistory, null, 2), "utf8");
  const migratedStatus = await requestJson(apiBase, "/api/status/c040");
  assert.equal(migratedStatus.body.tasks[0].status, "RUNNING");
  const migratedHistory = JSON.parse(await fs.readFile(path.join(dataDir, "history.json"), "utf8"));
  assert.equal(
    migratedHistory.find((item) => item.orderId === iraypleCreate.body.orderId).finishedAt,
    null,
  );
  await new Promise((resolve) => setTimeout(resolve, 600));
  const completedMigration = JSON.parse(
    await fs.readFile(path.join(dataDir, "history.json"), "utf8"),
  );
  assert.equal(
    completedMigration.find((item) => item.orderId === iraypleCreate.body.orderId).status,
    "COMPLETED",
  );
});
