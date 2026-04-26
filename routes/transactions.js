let router = require("express").Router();
const Transactions = require("../controllers/Transactions");
const TelegramPayments = require("../services/TelegramPayments");
const CryptoBotPayments = require("../services/CryptoBotPayments");
const Pricing = require("../services/Pricing");
const { asyncHandler, validate } = require("../middleware");
const z = require("../middleware/validate").z;

const amountSchema = z.object({
  value: z.coerce.number().positive(),
});

const withdrawSchema = z.object({
  body: amountSchema.extend({
    address: z.string().trim().min(16),
  }),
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
    balanceAmount: z.coerce.number().positive(),
  }),
  params: z.object({}).optional().default({}),
  query: z.object({}).optional().default({}),
});

const walletConnectSchema = z.object({
  body: z.object({
    address: z.string().trim().min(16),
    chain: z.coerce.number().int(),
    publicKey: z.string().trim().min(1),
    walletStateInit: z.string().trim().min(1),
  }),
  params: z.object({}).optional().default({}),
  query: z.object({}).optional().default({}),
});

const walletDepositSchema = z.object({
  body: z.object({
    balanceAmount: z.coerce.number().positive(),
  }),
  params: z.object({}).optional().default({}),
  query: z.object({}).optional().default({}),
});

const cryptoBotDepositSchema = z.object({
  body: z.object({
    balanceAmount: z.coerce.number().positive(),
    asset: z.string().trim().min(2).max(10),
  }),
  params: z.object({}).optional().default({}),
  query: z.object({}).optional().default({}),
});

const quoteSchema = z.object({
  body: z.object({}).optional().default({}),
  params: z.object({}).optional().default({}),
  query: z.object({
    balanceAmount: z.coerce.number().positive(),
  }),
});

router.get("/quote", validate(quoteSchema), asyncHandler(async (req, res) => {
  const result = await Pricing.getQuote(req.query.balanceAmount);
  res.status(200).send(result);
}));

router.post("/deposit", validate(depositInvoiceSchema), asyncHandler(async (req, res) => {
  const result = await TelegramPayments.createTopUpInvoice(req.user, req.body.balanceAmount);
  res.status(200).send(result);
}));

router.post("/wallet/connect", validate(walletConnectSchema), asyncHandler(async (req, res) => {
  const result = await Transactions.connectWallet(req.user.id, req.body);
  res.status(200).send(result);
}));

router.post("/deposit/wallet", validate(walletDepositSchema), asyncHandler(async (req, res) => {
  const result = await Transactions.createWalletDepositRequest(req.user.id, req.body.balanceAmount);
  res.status(200).send(result);
}));

router.post("/deposit/cryptobot", validate(cryptoBotDepositSchema), asyncHandler(async (req, res) => {
  const result = await CryptoBotPayments.createDepositInvoice(req.user.id, req.body.balanceAmount, req.body.asset);
  res.status(200).send(result);
}));

router.post("/withdraw", validate(withdrawSchema), asyncHandler(async (req, res) => {
  const result = await Transactions.withdrawRequest(req.user.id, req.body.value, req.body.address);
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
