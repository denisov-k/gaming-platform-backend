let router = require("express").Router();
const Raffle = require("../services/Raffle");
const DailyBox = require("../controllers/DailyBox");
const { asyncHandler } = require("../middleware");

// The weekly prize draw for inviting friends: prize, draw time, tickets.
router.get("/raffle", asyncHandler(async (req, res) => {
  res.status(200).send(await Raffle.overview(req.user.id));
}));

// The box of the day: its state, and opening today's.
router.get("/daily-box", asyncHandler(async (req, res) => {
  res.status(200).send(await DailyBox.state(req.user.id));
}));

router.post("/daily-box/open", asyncHandler(async (req, res) => {
  res.status(200).send(await DailyBox.open(req.user.id));
}));

module.exports = router;
