let router = require("express").Router();
const Raffle = require("../services/Raffle");
const { asyncHandler } = require("../middleware");

// The weekly prize draw for inviting friends: prize, draw time, tickets.
router.get("/raffle", asyncHandler(async (req, res) => {
  res.status(200).send(await Raffle.overview(req.user.id));
}));

module.exports = router;
