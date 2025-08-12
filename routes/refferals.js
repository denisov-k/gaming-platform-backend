let router = require("express").Router();
const { checkSchema } = require('express-validator');
const Refferals = require("../controllers/Refferals");
const Transactions = require("../controllers/Transactions");

router.get("/links", (req, res) => {
  return Refferals.getLinksList(req.user.id, req.query.type)
    .then(result => {
      res.status(200).send(result);
    })
    .catch(err => {
      res.status(400).send({ message: err.message });
    });
})

router.get("/referrals", (req, res) => {
  return Refferals.getReferralsList(req.user.id, req.query.type)
    .then(result => {
      res.status(200).send(result);
    })
    .catch(err => {
      res.status(400).send({ message: err.message });
    });
})

router.get("/stats", (req, res) => {
  return Transactions.getStats(req.user.id)
    .then(result => {
      res.status(200).send(result);
    })
    .catch(err => {
      res.status(400).send({ message: err.message });
    });
})

router.post("/create", (req, res) => {

  checkSchema({
    reusable: { isBoolean: true },
    rakeback: { isNumeric: true },
    commission: { isNumeric: true },
  })

  const { rakeback, commission, reusable, type } = req.body;

  return Refferals.createLink(req.user.id, rakeback, commission, reusable, type)
    .then(result => {
      res.status(200).send({ link: result });
    })
    .catch(err => {
      res.status(400).send({ message: err.message });
    });
})


router.post("/collect", (req, res) => {
  return Transactions.collect(req.user.id)
    .then(result => {
      res.status(200).send(result);
    })
    .catch(err => {
      res.status(500).send({ message: err.message });
    });
})

module.exports = router;
