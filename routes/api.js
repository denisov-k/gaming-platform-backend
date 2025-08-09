let router = require("express").Router();

const API = require("../controllers/API");

router.get("/identify", async(req, res) => {
  return API.identify(req, res);
})

router.post("/transaction", async (req, res) => {
  return API.transaction(req, res);
})

module.exports = router;
