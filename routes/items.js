let router = require("express").Router();

const Items = require("../controllers/Items");

router.get("/list", (req, res) => {
  return Items.getList(req.user.id)
    .then(result => {
      res.status(200).send(result);
    })
    .catch(err => {
      res.status(500).send({ message: err.message });
    });
})

module.exports = router;
