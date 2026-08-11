const express = require("express");
const { getConfig } = require("../services/store");

const router = express.Router();

router.get("/get/spots", async (req, res) => {
  const { robotId } = req.query;

  const config = await getConfig();

  if (!robotId) {
    const buffers = (config.pickupLocactions || []).flatMap(
      (group) => group.buffers || [],
    );
    return res.json({ ok: true, data: [...buffers, ...(config.buffers || [])] });
  }

  const picks = (config.spots || []).flatMap((group) => {
    return group[robotId] || [];
  });

  return res.json({
    ok: true,
    data: picks,
  });
});

module.exports = router;
