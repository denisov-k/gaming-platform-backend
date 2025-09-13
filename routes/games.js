let router = require("express").Router();

const Games = require("../controllers/Games");

router.get("/list", (req, res) => {
  return Games.getList()
    .then(result => {
      res.status(200).send(result);
    })
    .catch(err => {
      res.status(500).send({ message: err.message });
    });
})

router.get("/link", (req, res) => {
  if (typeof req.query.id === "undefined") return res.status(400).send({ error: "Missing game ID" });

  return Games.getLink(req.query.id)
    .then(result => {
      res.status(200).send({ link: result });
    })
    .catch(err => {
      res.status(500).send({ message: err.message });
    });
})

module.exports = router;
