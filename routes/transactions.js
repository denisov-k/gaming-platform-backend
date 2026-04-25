let router = require("express").Router();
const Transactions = require("../controllers/Transactions");

router.post("/connect_wallet", (req, res) => {
  return Transactions.connectWallet(req.body.address, req.body.chain,
    req.body.publicKey, req.body.walletStateInit, req.user.id)
    .then(result => {
      res.status(200).send(result);
    })
    .catch(err => {
      res.status(400).send({ message: err.message });
    });
})

router.post("/deposit", (req, res) => {
  return Transactions.getWalletForDeposit()
    .then(result => {
      res.status(200).send({ wallet: result });
    })
    .catch(err => {
      res.status(400).send({ message: err.message });
    });
})

router.post("/withdraw", (req, res) => {
  if (!Number.isFinite(Number(req.body.value)) || Number(req.body.value) <= 0)
    return res.status(400).send({ message: 'Missing or incorrect value' });

  return Transactions.withdrawRequest(req.user.id, req.body.value)
    .then(result => {
      res.status(200).send(result);
    })
    .catch(err => {
      res.status(400).send({ message: err.message });
    });
})

router.post("/transfer", (req, res) => {
  if (!Number.isFinite(Number(req.body.value)) || Number(req.body.value) <= 0)
    return res.status(400).send({ message: 'Missing or incorrect value' });

  return Transactions.transfer(req.user.id, req.body.target, req.body.value)
    .then(result => {
      res.status(200).send(result);
    })
    .catch(err => {
      res.status(400).send({ message: err.message });
    });
})

router.get("/history", (req, res) => {
  return Transactions.getTransactions(req.user.id)
    .then(result => {
      res.status(200).send(result);
    })
    .catch(err => {
      res.status(500).send({ message: err.message });
    });
})

module.exports = router;
