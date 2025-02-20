let router = require("express").Router();
const Storage = require("../services/Storage");
const Config = require('../services/Config').data['api'];

router.get("/identify", async(req, res) => {
  console.log(req.query);

  if (!req.query.token)
    return res.status(500).send({ message: 'Missing token value' });

  const session = await Storage.db.session.findOne({
    where: {
      token: req.query.token
    }
  })

  if (!session)
    return res.status(500).send({ message: 'Session not found' });

  const user = await Storage.db.user.findOne({
    where: {
      id: session.user_id
    }
  })

  if (!user)
    return res.status(500).send({ message: 'User not found' });

  const result = {
    id: user.id,
    name: user.name,
    email: user.email,
    balance: user.balance || 0
  }

  res.send(result);
})

router.post("/transaction", (req, res) => {
  console.log(req.body);
  res.send('ok');
})

module.exports = router;