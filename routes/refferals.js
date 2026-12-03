let router = require("express").Router();
const Refferals = require("../controllers/Refferals");
const Transactions = require("../controllers/Transactions");
const { asyncHandler, validate } = require("../middleware");
const z = require("../middleware/validate").z;

const referralTypeSchema = z.object({
  body: z.object({}).optional().default({}),
  params: z.object({}).optional().default({}),
  query: z.object({
    type: z.enum(['player', 'agent']).optional(),
  }),
});

const createLinkSchema = z.object({
  body: z.object({
    rakeback: z.coerce.number().min(0).max(100).optional().nullable(),
    commission: z.coerce.number().min(0).max(100).optional().nullable(),
    reusable: z.coerce.boolean(),
    type: z.enum(['player', 'agent']),
  }),
  params: z.object({}).optional().default({}),
  query: z.object({}).optional().default({}),
});

router.get("/links", validate(referralTypeSchema), asyncHandler(async (req, res) => {
  const result = await Refferals.getLinksList(req.user.id, req.query.type);
  res.status(200).send(result);
}));

router.get("/referrals", validate(referralTypeSchema), asyncHandler(async (req, res) => {
  const result = await Refferals.getReferralsList(req.user.id, req.query.type);
  res.status(200).send(result);
}));

router.get("/stats", asyncHandler(async (req, res) => {
  const result = await Transactions.getStats(req.user.id);
  const referral = require("../services/Config").data.referral || {};
  res.status(200).send({
    ...result,
    // What an inviter gets: this percent of every bet of their friends.
    referral: { enabled: Boolean(referral.enabled), turnover_percent: Number(referral.turnoverPercent) || 0 },
  });
}));

router.post("/create", validate(createLinkSchema), asyncHandler(async (req, res) => {
  const { rakeback, commission, reusable, type } = req.body;
  const result = await Refferals.createLink(req.user.id, rakeback, commission, reusable, type);
  res.status(200).send({ link: result });
}));


router.post("/collect", asyncHandler(async (req, res) => {
  const result = await Transactions.collect(req.user.id);
  res.status(200).send(result);
}));

module.exports = router;
