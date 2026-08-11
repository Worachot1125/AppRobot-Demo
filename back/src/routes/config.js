const express = require("express");
const { getConfig, saveConfig } = require("../services/store");

const router = express.Router();

function validateConfig(config) {
  const rcsItems = Array.isArray(config.rcs) ? config.rcs : [];
  const ids = new Set();
  for (const rcs of rcsItems) {
    if (!rcs.id) throw new Error("Every RCS connection requires an id");
    if (ids.has(String(rcs.id))) throw new Error(`Duplicate RCS id: ${rcs.id}`);
    ids.add(String(rcs.id));
    if (!String(rcs.baseUrl || "").trim()) throw new Error(`baseUrl is required for ${rcs.id}`);
    const type = String(rcs.type || "irayple").toLowerCase();
    if (!["irayple", "tusk"].includes(type)) throw new Error(`Unsupported RCS type: ${rcs.type}`);
    rcs.type = type;
  }
  for (const robot of config.robots || []) {
    if (!ids.has(String(robot.rcsId))) {
      throw new Error(`Robot ${robot.id} references unknown RCS ${robot.rcsId}`);
    }
  }
  if (rcsItems.some((rcs) => rcs.type === "tusk")) {
    config.statusRefreshIntervalMs = Math.max(Number(config.statusRefreshIntervalMs) || 5000, 5000);
  }
}

router.get("/", async (req, res) => {
  const config = await getConfig();
  res.json(config);
});

router.put("/", async (req, res) => {
  try {
    const nextConfig = req.body || {};
    validateConfig(nextConfig);
    await saveConfig(nextConfig);
    res.json({ ok: true });
  } catch (error) {
    res.status(400).json({ error: error.message || "Invalid config" });
  }
});

module.exports = router;
