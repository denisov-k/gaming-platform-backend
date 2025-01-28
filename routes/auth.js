let router = require("express").Router();

const Auth = require("../controllers/Auth");

router.post("/sign_up", (req, res) => {
  if (!req.body.address) return res.status(400).send({ error: "Missing address value" });
  if (!req.body.publicKey) return res.status(400).send({ error: "Missing publicKey value" });

  return Auth.signup(req, res)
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

module.exports = router;