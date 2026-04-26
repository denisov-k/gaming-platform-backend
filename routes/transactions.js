let router = require("express").Router();
const Transactions = require("../controllers/Transactions");
const TelegramPayments = require("../services/TelegramPayments");
const { asyncHandler, validate } = require("../middleware");
const z = require("../middleware/validate").z;

const connectWalletSchema = z.object({
  body: z.object({
    address: z.string().min(1),
    chain: z.string().min(1),
    publicKey: z.string().optional().nullable(),
    walletStateInit: z.any().optional().nullable(),
  }),
  params: z.object({}).optional().default({}),
  query: z.object({}).optional().default({}),
});

const amountSchema = z.object({
  value: z.coerce.number().positive(),
});

const withdrawSchema = z.object({
  body: amountSchema,
  params: z.object({}).optional().default({}),
  query: z.object({}).optional().default({}),
});

const transferSchema = z.object({
  body: amountSchema.extend({
    target: z.coerce.number().int().positive(),
  }),
  params: z.object({}).optional().default({}),
  query: z.object({}).optional().default({}),
});

const depositInvoiceSchema = z.object({
  body: z.object({
    value: z.coerce.number().int().positive(),
  }),
  params: z.object({}).optional().default({}),
  query: z.object({}).optional().default({}),
});

router.post("/connect_wallet", validate(connectWalletSchema), asyncHandler(async (req, res) => {
  const result = await Transactions.connectWallet(req.body.address, req.body.chain,
    req.body.publicKey, req.body.walletStateInit, req.user.id);
  res.status(200).send(result);
}));

router.post("/deposit", validate(depositInvoiceSchema), asyncHandler(async (req, res) => {
  const result = await TelegramPayments.createTopUpInvoice(req.user, req.body.value);
  res.status(200).send(result);
}));

router.post("/withdraw", validate(withdrawSchema), asyncHandler(async (req, res) => {
  const result = await Transactions.withdrawRequest(req.user.id, req.body.value);
  res.status(200).send(result);
}));

router.post("/transfer", validate(transferSchema), asyncHandler(async (req, res) => {
  const result = await Transactions.transfer(req.user.id, req.body.target, req.body.value);
  res.status(200).send(result);
}));

router.get("/history", asyncHandler(async (req, res) => {
  const result = await Transactions.getTransactions(req.user.id);
  res.status(200).send(result);
}));

module.exports = router;
