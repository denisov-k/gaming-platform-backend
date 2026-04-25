let router = require("express").Router();

const Items = require("../controllers/Items");
const { asyncHandler } = require("../middleware");

router.get("/list", asyncHandler(async (req, res) => {
  const result = await Items.getList(req.user.id);
  res.status(200).send(result);
}));

module.exports = router;
