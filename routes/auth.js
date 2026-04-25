let router = require("express").Router();

const Auth = require("../controllers/Auth");

const { requireAuth } = require('../middleware');

router.post("/sign_up", (req, res) => {
  return Auth.signUp(req, res)
    .catch(err => {
      res.status(500).send({ message: err.message });
    });
})

router.post("/sign_in", (req, res) => {
  return Auth.signIn(req, res)
    .catch(err => {
      res.status(500).send({ message: err.message });
    });
})

router.post("/telegram", (req, res) => {
  if (!req.body.tgData) return res.status(400).send({ error: "Missing tgData value" });

  return Auth.telegram(req, res)
    .catch(err => {
      res.status(500).send({ message: err.message });
    });
})

router.post("/reset", (req, res) => {
  return Auth.reset(req, res)
    .catch(err => {
      res.status(500).send({ message: err.message });
    });
})

/*
    router.post("/recovery", (req, res) => {

    })
 */

router.use(requireAuth);

router.get("/identify", (req, res) => {
  return Auth.identify(req, res);
});

router.post("/sign_out", (req, res) => {
  return Auth.signOut(req, res);
});

module.exports = router;
