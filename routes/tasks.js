let router = require("express").Router();

const Tasks = require("../controllers/Tasks");
const { asyncHandler, validate } = require("../middleware");
const z = require("../middleware/validate").z;

const completeTaskSchema = z.object({
  body: z.object({
    task_id: z.coerce.number().int().positive(),
  }),
  params: z.object({}).optional().default({}),
  query: z.object({}).optional().default({}),
});

router.get("/list", asyncHandler(async (req, res) => {
  const result = await Tasks.getTasks(req.user.id);
  res.status(200).send(result);
}));

router.post("/complete", validate(completeTaskSchema), asyncHandler(async (req, res) => {
  await Tasks.complete(req.user.id, req.body.task_id);
  res.status(200).send({ result: "OK" });
}));

module.exports = router;
