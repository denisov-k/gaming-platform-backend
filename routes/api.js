let router = require("express").Router();

const API = require("../controllers/API");
const { asyncHandler } = require("../middleware");

router.get("/identify", asyncHandler(async (req, res) => {
  await API.identify(req, res);
}));

router.post("/transaction", asyncHandler(async (req, res) => {
  await API.transaction(req, res);
}));

module.exports = router;
