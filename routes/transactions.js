let router = require("express").Router();
const Storage = require("../controllers/Storage");
const Transactions = require("../controllers/Transactions");

router.post("/top_up", (req, res) => {
  if (!req.body.boc) return res.status(400).send({ error: "Missing boc value" });

  return Transactions.increase(req.body.boc, req.body.amount, req.body.address)
    .then(result => {
      res.status(200).send(result);
    })
    .catch(err => {
      res.status(500).send({ message: err.message });
    });
})

module.exports = router;