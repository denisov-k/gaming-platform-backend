let router = require("express").Router();
const Storage = require("../services/Storage");
const Config = require('../services/Config').data['api'];

/*router.use((req, res, next) => {
  if (req.body.secret)
})*/

router.get("/identify", async(req, res) => {
  console.log(req.body);

  const user = await Storage.db.user.findOne({
    where: {
      id: 1
    }
  })

  const result = {
    id: user.id,
    name: user.name,
    email: user.email
  }

  res.send(result);
})

router.post("/transaction", (req, res) => {
  console.log(req.body);
  res.send('ok');
})

module.exports = router;