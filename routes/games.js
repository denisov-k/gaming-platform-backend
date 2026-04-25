let router = require("express").Router();

const Games = require("../controllers/Games");
const GameAuth = require("../services/GameAuth");
const { asyncHandler, validate } = require("../middleware");
const z = require("../middleware/validate").z;

const getLinkSchema = z.object({
  body: z.object({}).optional().default({}),
  params: z.object({}).optional().default({}),
  query: z.object({
    id: z.coerce.number().int().positive(),
  })
});

router.get("/list", asyncHandler(async (_req, res) => {
  const result = await Games.getList();
  res.status(200).send(result);
}));

router.get("/link", validate(getLinkSchema), asyncHandler(async (req, res) => {
  const result = await Games.getLink(req.query.id);
  const token = GameAuth.createToken(req.session, req.user);
  res.status(200).send({ link: result, token });
}));

module.exports = router;
