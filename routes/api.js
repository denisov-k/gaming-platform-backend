let router = require("express").Router();

const API = require("../controllers/API");
const { asyncHandler, validate } = require("../middleware");
const z = require("../middleware/validate").z;

const identifySchema = z.object({
  body: z.object({}).optional().default({}),
  params: z.object({}).optional().default({}),
  query: z.object({
    token: z.string().min(1),
  })
});

const transactionSchema = z.object({
  body: z.object({
    token: z.string().min(1),
    type: z.enum(['purchase', 'return', 'win', 'rake']),
    value: z.coerce.number().positive(),
  }),
  params: z.object({}).optional().default({}),
  query: z.object({}).optional().default({}),
});

router.get("/identify", validate(identifySchema), asyncHandler(async (req, res) => {
  await API.identify(req, res);
}));

router.post("/transaction", validate(transactionSchema), asyncHandler(async (req, res) => {
  await API.transaction(req, res);
}));

module.exports = router;
