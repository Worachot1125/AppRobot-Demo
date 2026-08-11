const { getConfig, getHistory, saveHistory } = require("./store");
const {
  normalizeRcsType,
  buildIraypleTaskPayload,
  buildTuskTaskPayload,
  sendTaskOrder,
  sendTaskOrderTuskrobot,
  getTaskOrderStatus,
  cancelTask,
  cancelTuskTask,
  continueTuskTask,
} = require("./rcs");

const IRAYPLE_TASK_STATUS = {
  1: "NOT_SENT",
  3: "CANCELLED",
  4: "SENDING",
  5: "FAILED",
  6: "RUNNING",
  7: "EXECUTION_FAILED",
  8: "COMPLETED",
  9: "ISSUED",
  10: "WAIT_CONFIRMATION",
};
const TERMINAL_STATUSES = new Set([
  "CANCELLED",
  "COMPLETED",
  "FAILED",
  "EXECUTION_FAILED",
  "POLL_ABANDONED",
]);
const RESUMABLE_STATUSES = new Set([
  "QUEUED",
  "DELAYING",
  "SENDING",
  "RUNNING",
  "ISSUED",
  "WAIT_CONFIRMATION",
  // Legacy backend used SUCCESS for "addTask accepted", not task completed.
  "SUCCESS",
]);
const MAX_CONSECUTIVE_POLL_FAILURES = 30;
const queues = new Map();
let historyMutation = Promise.resolve();

function getQueueState(robotId) {
  const key = String(robotId);
  if (!queues.has(key)) {
    queues.set(key, {
      items: [],
      processing: false,
      current: null,
      delayTimer: null,
      pollTimer: null,
    });
  }
  return queues.get(key);
}

function mutateHistory(mutator) {
  const operation = historyMutation.then(async () => {
    const history = await getHistory();
    const result = await mutator(history);
    await saveHistory(history);
    return result;
  });
  historyMutation = operation.catch(() => {});
  return operation;
}

function appendHistory(entry) {
  return mutateHistory((history) => {
    history.unshift(entry);
    return entry;
  });
}

function updateHistory(orderId, updates) {
  return mutateHistory((history) => {
    const index = history.findIndex((item) => String(item.orderId) === String(orderId));
    if (index < 0) return null;
    history[index] = { ...history[index], ...updates };
    return history[index];
  });
}

async function findHistoryOrder(orderId) {
  await historyMutation;
  const history = await getHistory();
  return history.find((item) => String(item.orderId) === String(orderId)) || null;
}

function findRobotRcs(config, robot) {
  return (config.rcs || []).find((item) => String(item.id) === String(robot?.rcsId));
}

function buildContextFromOrder(config, order) {
  const robot = (config.robots || []).find(
    (item) => String(item.id) === String(order.robotId),
  );
  if (!robot) throw new Error(`Robot not found: ${order.robotId}`);
  const rcs = findRobotRcs(config, robot);
  if (!rcs) throw new Error(`RCS not found for robot: ${order.robotId}`);
  return {
    robot,
    rcs,
    rcsBaseUrl: rcs.baseUrl,
    startSpot: order.pickup,
    endSpot: order.drop,
  };
}

function getContextType(context) {
  return normalizeRcsType(context?.rcs?.type);
}

function clearStateTimers(state) {
  if (state.delayTimer) clearTimeout(state.delayTimer);
  if (state.pollTimer) clearInterval(state.pollTimer);
  state.delayTimer = null;
  state.pollTimer = null;
}

function releaseCurrent(robotId) {
  const state = getQueueState(robotId);
  clearStateTimers(state);
  state.processing = false;
  state.current = null;
  setImmediate(() => {
    processRobotQueue(robotId).catch((error) => {
      console.error(`[Queue] unable to process ${robotId}:`, error);
    });
  });
}

function releaseCurrentIfMatches(robotId, orderId) {
  const state = getQueueState(robotId);
  if (String(state.current?.order?.orderId) === String(orderId)) {
    releaseCurrent(robotId);
  }
}

async function failCurrent(robotId, orderId, error, response) {
  await updateHistory(orderId, {
    status: "FAILED",
    finishedAt: new Date().toISOString(),
    error: error?.message || String(error),
    ...(response === undefined ? {} : { rcsResponse: response }),
  });
  releaseCurrent(robotId);
}

async function sendCurrentJob(robotId) {
  const state = getQueueState(robotId);
  const job = state.current;
  if (!job) return { status: "QUEUED" };

  const { order, context } = job;
  const config = await getConfig();
  const type = getContextType(context);
  const rcs = context.rcs || findRobotRcs(config, context.robot);
  const baseUrl = context.rcsBaseUrl || rcs?.baseUrl;
  const startedAt = new Date().toISOString();

  await updateHistory(order.orderId, {
    status: "SENDING",
    startedAt,
    rcsId: rcs?.id || context.robot?.rcsId,
    rcsType: type,
  });

  if (!config.sendEnabled) {
    await updateHistory(order.orderId, {
      status: "COMPLETED",
      finishedAt: new Date().toISOString(),
      note: "Send disabled (simulation)",
    });
    releaseCurrent(robotId);
    return { status: "COMPLETED" };
  }

  try {
    if (type === "tusk") {
      const payload = buildTuskTaskPayload({
        order,
        robot: context.robot,
        startSpot: context.startSpot,
        endSpot: context.endSpot,
      });
      const response = await sendTaskOrderTuskrobot(baseUrl, payload);
      if (Number(response?.code) !== 200) {
        const error = new Error(response?.msg || "TUSK createTask rejected");
        await failCurrent(robotId, order.orderId, error, response);
        return { status: "FAILED", response };
      }
      await updateHistory(order.orderId, {
        status: "RUNNING",
        sentAt: new Date().toISOString(),
        rcsPayload: payload,
        rcsResponse: response,
      });
      // TUSK reports progress to /feedbackTask. Keep this robot queue locked until
      // the final target callback, a cancellation, or a manual release.
      return { status: "RUNNING", response };
    }

    const payload = buildIraypleTaskPayload({
      config,
      order,
      robot: context.robot,
      startSpot: context.startSpot,
      endSpot: context.endSpot,
    });
    const response = await sendTaskOrder(baseUrl, payload);
    if (Number(response?.code) !== 1000) {
      const error = new Error(response?.desc || "IRAYPLE addTask rejected");
      await failCurrent(robotId, order.orderId, error, response);
      return { status: "FAILED", response };
    }
    await updateHistory(order.orderId, {
      status: "RUNNING",
      sentAt: new Date().toISOString(),
      rcsPayload: payload,
      rcsResponse: response,
    });
    startIrayplePolling(robotId, order.orderId, baseUrl, config.pollingIntervalMs || 2000);
    return { status: "RUNNING", response };
  } catch (error) {
    console.error(`[Queue] send failed for ${order.orderId}:`, error.response?.data || error.message);
    await failCurrent(robotId, order.orderId, error, error.response?.data);
    return { status: "FAILED" };
  }
}

function scheduleDelayedSend(robotId, remainingMs) {
  const state = getQueueState(robotId);
  const orderId = state.current?.order?.orderId;
  state.delayTimer = setTimeout(() => {
    state.delayTimer = null;
    sendCurrentJob(robotId).catch(async (error) => {
      await failCurrent(robotId, orderId, error);
    });
  }, Math.max(remainingMs, 0));
}

function startIrayplePolling(robotId, orderId, baseUrl, intervalMs) {
  const state = getQueueState(robotId);
  if (state.pollTimer) clearInterval(state.pollTimer);
  let failures = 0;

  state.pollTimer = setInterval(async () => {
    try {
      const result = await getTaskOrderStatus(baseUrl, orderId);
      if (Number(result?.code) !== 1000 || !result?.data) {
        failures += 1;
        await updateHistory(orderId, { lastPollError: result?.desc || "Invalid poll response" });
      } else {
        failures = 0;
        const statusCode = Number(result.data.status);
        const status = IRAYPLE_TASK_STATUS[statusCode] || "UNKNOWN";
        await updateHistory(orderId, {
          status,
          taskStatusCode: statusCode,
          taskOrderDetail: result.data.taskOrderDetail || [],
          lastPollAt: new Date().toISOString(),
        });
        if (TERMINAL_STATUSES.has(status)) {
          await updateHistory(orderId, { finishedAt: new Date().toISOString() });
          releaseCurrent(robotId);
          return;
        }
      }

      if (failures >= MAX_CONSECUTIVE_POLL_FAILURES) {
        await updateHistory(orderId, {
          status: "POLL_ABANDONED",
          finishedAt: new Date().toISOString(),
          note: `Stopped polling after ${MAX_CONSECUTIVE_POLL_FAILURES} errors`,
        });
        releaseCurrent(robotId);
      }
    } catch (error) {
      failures += 1;
      await updateHistory(orderId, { lastPollError: error.message });
      if (failures >= MAX_CONSECUTIVE_POLL_FAILURES) {
        await updateHistory(orderId, {
          status: "POLL_ABANDONED",
          finishedAt: new Date().toISOString(),
          note: `Stopped polling after ${MAX_CONSECUTIVE_POLL_FAILURES} errors`,
        });
        releaseCurrent(robotId);
      }
    }
  }, Math.max(Number(intervalMs) || 2000, 500));
}

async function processRobotQueue(robotId) {
  const state = getQueueState(robotId);
  if (state.processing) {
    return { status: state.current?.order?.status || "RUNNING" };
  }

  let job = state.items.shift();
  if (!job) {
    const history = await getHistory();
    const persisted = [...history]
      .filter(
        (item) => String(item.robotId) === String(robotId) && RESUMABLE_STATUSES.has(item.status),
      )
      .sort((a, b) => new Date(a.createdAt || 0) - new Date(b.createdAt || 0))[0];
    if (!persisted) return { status: "IDLE" };
    const config = await getConfig();
    job = { order: persisted, context: buildContextFromOrder(config, persisted) };
  }

  state.processing = true;
  state.current = job;
  const { order } = job;
  const type = getContextType(job.context);

  if (["RUNNING", "ISSUED", "WAIT_CONFIRMATION", "SUCCESS"].includes(order.status)) {
    if (order.status === "SUCCESS") {
      order.status = "RUNNING";
      await updateHistory(order.orderId, {
        status: "RUNNING",
        finishedAt: null,
        note: "Migrated legacy SUCCESS (task accepted) to RUNNING",
      });
    }
    if (type === "irayple") {
      const config = await getConfig();
      startIrayplePolling(
        robotId,
        order.orderId,
        job.context.rcsBaseUrl || job.context.rcs?.baseUrl,
        config.pollingIntervalMs || 2000,
      );
    }
    return { status: order.status };
  }

  const delaySeconds = Math.max(Number(order.delaySeconds) || 0, 0);
  const existingDelayUntil = order.delayUntil ? new Date(order.delayUntil).getTime() : 0;
  const delayUntil = existingDelayUntil || Date.now() + delaySeconds * 1000;
  const remainingMs = Math.max(delayUntil - Date.now(), 0);
  if ((order.status === "DELAYING" || delaySeconds > 0) && remainingMs > 0) {
    await updateHistory(order.orderId, {
      status: "DELAYING",
      delayStartedAt: order.delayStartedAt || new Date().toISOString(),
      delayUntil: new Date(delayUntil).toISOString(),
    });
    scheduleDelayedSend(robotId, remainingMs);
    return { status: "DELAYING" };
  }

  return sendCurrentJob(robotId);
}

async function dispatchOrderImmediate(order, context = {}) {
  const config = await getConfig();
  const resolvedContext = {
    ...buildContextFromOrder(config, order),
    ...context,
  };
  resolvedContext.rcs = context.rcs || findRobotRcs(config, resolvedContext.robot);
  resolvedContext.rcsBaseUrl = context.rcsBaseUrl || resolvedContext.rcs?.baseUrl;
  const rcsType = getContextType(resolvedContext);

  const historyEntry = {
    ...order,
    status: "QUEUED",
    rcsId: resolvedContext.rcs?.id || resolvedContext.robot?.rcsId,
    rcsType,
    createdAt: order.createdAt || new Date().toISOString(),
  };
  await appendHistory(historyEntry);

  const state = getQueueState(order.robotId);
  state.items.push({ order: historyEntry, context: resolvedContext });
  if (state.processing) return { status: "QUEUED" };
  return processRobotQueue(order.robotId);
}

async function cancelQueuedOrder(orderId) {
  const order = await findHistoryOrder(orderId);
  if (!order) throw Object.assign(new Error("Order not found"), { statusCode: 404 });
  if (!["QUEUED", "DELAYING"].includes(order.status)) {
    throw Object.assign(new Error(`Order cannot be cancelled while ${order.status}`), {
      statusCode: 409,
    });
  }

  const state = getQueueState(order.robotId);
  state.items = state.items.filter((item) => String(item.order.orderId) !== String(orderId));
  await updateHistory(orderId, {
    status: "CANCELLED",
    finishedAt: new Date().toISOString(),
    note: "Cancelled before sending to RCS",
  });
  releaseCurrentIfMatches(order.robotId, orderId);
  return { ok: true, orderId, status: "CANCELLED" };
}

async function cancelRunningOrder(orderId, releaseOnly = false) {
  const order = await findHistoryOrder(orderId);
  if (!order) throw Object.assign(new Error("Order not found"), { statusCode: 404 });
  if (!RESUMABLE_STATUSES.has(order.status)) {
    throw Object.assign(new Error(`Order cannot be cancelled while ${order.status}`), {
      statusCode: 409,
    });
  }

  const config = await getConfig();
  const context = buildContextFromOrder(config, order);
  const type = normalizeRcsType(order.rcsType || context.rcs.type);
  let response = null;
  if (!releaseOnly) {
    response =
      type === "tusk"
        ? await cancelTuskTask(context.rcs.baseUrl, orderId)
        : await cancelTask(context.rcs.baseUrl, [{ orderId: String(orderId) }]);
    const ok = type === "tusk" ? Number(response?.code) === 200 : Number(response?.code) === 1000;
    if (!ok) {
      const message = response?.msg || response?.desc || "RCS rejected cancellation";
      throw Object.assign(new Error(message), { statusCode: 409, payload: { rcsResponse: response } });
    }
  }

  await updateHistory(orderId, {
    status: "CANCELLED",
    finishedAt: new Date().toISOString(),
    cancelResponse: response,
    note: releaseOnly ? "Released locally without RCS cancellation" : "Cancelled in RCS",
  });
  releaseCurrentIfMatches(order.robotId, orderId);
  return { ok: true, orderId, status: "CANCELLED", rcsResponse: response };
}

async function continueRunningOrder(orderId) {
  const order = await findHistoryOrder(orderId);
  if (!order) throw Object.assign(new Error("Order not found"), { statusCode: 404 });
  const config = await getConfig();
  const context = buildContextFromOrder(config, order);
  const type = normalizeRcsType(order.rcsType || context.rcs.type);
  if (type !== "tusk") {
    throw Object.assign(new Error("Continue endpoint is currently exposed for TUSK tasks only"), {
      statusCode: 400,
    });
  }
  const response = await continueTuskTask(context.rcs.baseUrl, orderId);
  if (Number(response?.code) !== 200) {
    throw Object.assign(new Error(response?.msg || "TUSK continueTask rejected"), {
      statusCode: 409,
      payload: { rcsResponse: response },
    });
  }
  await updateHistory(orderId, { status: "RUNNING", continueResponse: response });
  return { ok: true, orderId, status: "RUNNING", rcsResponse: response };
}

async function handleTuskFeedback({ taskId, deviceId, targetPoint }) {
  const order = await findHistoryOrder(taskId);
  if (!order) throw Object.assign(new Error("Task not found"), { statusCode: 404 });
  const config = await getConfig();
  const robot = (config.robots || []).find((item) => String(item.id) === String(order.robotId));
  const rcs = findRobotRcs(config, robot);
  if (normalizeRcsType(order.rcsType || rcs?.type) !== "tusk") {
    throw Object.assign(new Error("Task does not belong to TUSK"), { statusCode: 400 });
  }
  if (robot?.deviceNum && String(robot.deviceNum) !== String(deviceId)) {
    throw Object.assign(new Error("deviceId does not match the task robot"), { statusCode: 409 });
  }

  const feedback = {
    deviceId: String(deviceId),
    targetPoint: String(targetPoint),
    receivedAt: new Date().toISOString(),
  };
  const feedbacks = [...(order.tuskFeedback || [])];
  const duplicate = feedbacks.some(
    (item) => item.deviceId === feedback.deviceId && item.targetPoint === feedback.targetPoint,
  );
  if (!duplicate) feedbacks.push(feedback);
  const completed = String(targetPoint) === String(order.drop?.rcsPosition);
  await updateHistory(taskId, {
    status: completed ? "COMPLETED" : "RUNNING",
    currentTarget: String(targetPoint),
    tuskFeedback: feedbacks,
    ...(completed ? { finishedAt: new Date().toISOString() } : {}),
  });
  if (completed) releaseCurrentIfMatches(order.robotId, taskId);
  return { ok: true, taskId: String(taskId), status: completed ? "COMPLETED" : "RUNNING" };
}

function getQueueSnapshot(robotId) {
  const state = getQueueState(robotId);
  return {
    pending: state.items.length,
    processing: state.processing,
    currentOrderId: state.current?.order?.orderId || null,
  };
}

module.exports = {
  dispatchOrderImmediate,
  processRobotQueue,
  cancelQueuedOrder,
  cancelRunningOrder,
  continueRunningOrder,
  handleTuskFeedback,
  getQueueSnapshot,
  buildContextFromOrder,
};
