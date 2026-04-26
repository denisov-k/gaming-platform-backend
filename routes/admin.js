let router = require("express").Router();
const Transactions = require("../controllers/Transactions");
const Users = require("../controllers/Users");
const { asyncHandler, validate } = require("../middleware");
const z = require("../middleware/validate").z;
const AppError = require("../services/HttpError");

const adminTransactionSchema = z.object({
  body: z.object({
    id: z.coerce.number().int().positive(),
    value: z.coerce.number().positive(),
    reason: z.string().min(1),
    type: z.enum(['increase', 'decrease']),
  }),
  params: z.object({}).optional().default({}),
  query: z.object({}).optional().default({}),
});

const executeTransactionSchema = z.object({
  body: z.object({
    id: z.coerce.number().int().positive(),
  }),
  params: z.object({}).optional().default({}),
  query: z.object({}).optional().default({}),
});

const rejectTransactionSchema = executeTransactionSchema;

const updateUserSchema = z.object({
  body: z.object({
    user_id: z.coerce.number().int().positive(),
    name: z.string().optional(),
    password: z.string().optional(),
    referrer_id: z.coerce.number().int().positive().optional(),
    rakeback: z.coerce.number().min(0).optional(),
    agency: z.coerce.number().min(0).optional(),
    role_id: z.coerce.number().int().positive().optional(),
  }),
  params: z.object({}).optional().default({}),
  query: z.object({}).optional().default({}),
});

router.post("/transactions", validate(adminTransactionSchema), asyncHandler(async (req, res) => {
  const { id, value, reason, type } = req.body;

  let result;
  if (type === 'increase')
    result = await Transactions.increase(id, value, reason, {}, true)
  else if (type === 'decrease')
    result = await Transactions.decrease(id, value, reason, {}, true);
  else
    throw AppError.badRequest('Incorrect transaction type');

  res.status(200).send(result);
}));

router.post("/transactions/execute", validate(executeTransactionSchema), asyncHandler(async (req, res) => {
  const result = await Transactions.execute(req.body.id, req.user.id);
  res.status(200).send(result);
}));

router.post("/transactions/reject", validate(rejectTransactionSchema), asyncHandler(async (req, res) => {
  const result = await Transactions.reject(req.body.id, req.user.id);
  res.status(200).send(result);
}));


router.get("/transactions/history", asyncHandler(async (_req, res) => {
  const result = await Transactions.getAllTransactions();
  res.status(200).send(result);
}));


router.get("/users/list", asyncHandler(async (req, res) => {
  const result = await Users.getList(req.query.offset, req.query.limit);
  res.status(200).send(result);
}));

router.post("/users/update", validate(updateUserSchema), asyncHandler(async (req, res) => {
  const result = await Users.update(req.body.user_id, req.body.name, req.body.password,
    req.body.referrer_id, req.body.rakeback, req.body.agency, req.body.role_id);
  res.status(200).send(result);
}));

/*router.post("/reset", (req, res) => {
  return Users.update()
    .then(result => {
      res.status(200).send(result);
    })
    .catch(err => {
      res.status(500).send({ message: err.message });
    });
})*/

module.exports = router;
