const router = require("express").Router();
const Health = require("../controllers/Health");
const { asyncHandler } = require("../middleware");

router.get("/live", asyncHandler(async (_req, res) => {
  const result = await Health.getLiveStatus();
  res.status(200).send(result);
}));

router.get("/ready", asyncHandler(async (_req, res) => {
  const result = await Health.getReadyStatus();
  res.status(200).send(result);
}));

module.exports = router;
