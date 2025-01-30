let router = require("express").Router();

const Auth = require("../controllers/Auth");

router.post("/sign_up", (req, res) => {
  if (!req.body.email) return res.status(400).send({ error: "Missing email value" });
  if (!req.body.password) return res.status(400).send({ error: "Missing password value" });

  return Auth.signup(req, res)
    .catch(err => {
      res.status(500).send({ message: err.message });
    });
})

router.post("/telegram", (req, res) => {
  if (!req.body.tgData) return res.status(400).send({ error: "Missing tgData value" });

  return Auth.telegram(req.body)
    .catch(err => {
      res.status(500).send({ message: err.message });
    });
})

router.get("/identify", (req, res) => {
  return Auth.identify(req, res);
});

router.post("/logout", (req, res) => {
  try {
    if (req.userId) {
      res
        .setHeader("set-cookie", [`session=${""}; HttpOnly; Path=/; Max-Age=0`])
        .json({ message: "logged out" });
    } else {
      res.status(400).send("not logged in");
    }
  } catch (e) {
    res.status(400).send("bad request");
  }
});

router.post("/recovery", (req, res) => {

})

module.exports = router;