let router = require("express").Router();
const Transactions = require("../controllers/Transactions");
const Users = require("../controllers/Users");

router.post("/transactions", (req, res) => {
  const { id, value, reason, type } = req.body;

  if (!id)
    return res.status(500).send({ message: 'Missing id' });

  let transaction;

  if (type === 'increase')
    transaction = Transactions.increase(id, value, reason, {}, true)
  else if (type === 'decrease')
    transaction = Transactions.decrease(id, value, reason, {}, true);

  return transaction
    .then(result => {
      res.status(200).send({ balance: result });
    })
    .catch(err => {
      res.status(500).send({ message: err.message });
    });
})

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


router.get("/users/list", (req, res) => {
  return Users.getList(req.query.offset, req.query.limit)
    .then(result => {
      res.status(200).send(result);
    })
    .catch(err => {
      res.status(500).send({ message: err.message });
    });
})

router.post("/users/update", (req, res) => {
  return Users.update(req.body.user_id, req.body.name, req.body.password,
    req.body.referrer_id, req.body.rakeback, req.body.agency, req.body.role_id)
    .then(result => {
      res.status(200).send(result);
    })
    .catch(err => {
      res.status(500).send({ message: err.message });
    });
})

/*router.post("/reset", (req, res) => {
  return Users.update()
    .then(result => {
      res.status(200).send(result);
    })
    .catch(err => {
      res.status(500).send({ message: err.message });
    });
})*/

module.exports = router;
