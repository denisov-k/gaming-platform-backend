let router = require("express").Router();
const Transactions = require("../controllers/Transactions");

router.get("/identify", (req, res) => {
  console.log(req.body);
  res.send('ok');
})

router.post("/transaction", (req, res) => {
  console.log(req.body);
  res.send('ok');
})

module.exports = router;