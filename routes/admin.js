let router = require("express").Router();
const Transactions = require("../controllers/Transactions");

router.post("/transactions/execute", (req, res) => {
  if (!req.body.id)
    return res.status(500).send({ message: 'Missing id' });

  return Transactions.execute(req.body.id)
    .then(result => {
      res.status(200).send(result);
    })
    .catch(err => {
      res.status(500).send({ message: err.message });
    });
})


router.get("/transactions/history", (req, res) => {
  return Transactions.getAllTransactions()
    .then(result => {
      res.status(200).send(result);
    })
    .catch(err => {
      res.status(500).send({ message: err.message });
    });
})

module.exports = router;