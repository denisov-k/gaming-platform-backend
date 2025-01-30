let router = require("express").Router();
const Transactions = require("../controllers/Transactions");

router.post("/deposit", (req, res) => {
  if (!req.body.boc) return res.status(400).send({ error: "Missing boc value" });

  return Transactions.increase(req.body.boc, req.body.amount, req.body.address)
    .then(result => {
      res.status(200).send(result);
    })
    .catch(err => {
      res.status(500).send({ message: err.message });
    });
})

router.post("withdraw", (req, res) => {

})

router.post("transfer", (req, res) => {

})

router.get("/history", (req, res) => {
  return Transactions.getTransactions(req.userId)
    .then(result => {
      res.status(200).send(result);
    })
    .catch(err => {
      res.status(500).send({ message: err.message });
    });
})

module.exports = router;