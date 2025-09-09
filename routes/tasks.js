let router = require("express").Router();

const Tasks = require("../controllers/Tasks");

router.get("/list", (req, res) => {
  return Tasks.getTasks(req.user.id)
    .then(result => {
      res.status(200).send(result);
    })
    .catch(err => {
      res.status(500).send({ message: err.message });
    });
})

router.post("/complete", (req, res) => {
  if (typeof req.body.task_id === "undefined") return res.status(400).send({ error: "Missing task ID" });

  return Tasks.complete(req.user.id, req.body.task_id)
    .then(result => {
      res.status(200).send({ result: "OK" });
    })
    .catch(err => {
      res.status(500).send({ message: err.message });
    });
})

module.exports = router;
