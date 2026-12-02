let router = require("express").Router();
const Transactions = require("../controllers/Transactions");
const TelegramPayments = require("../services/TelegramPayments");
const CryptoBotPayments = require("../services/CryptoBotPayments");
const Pricing = require("../services/Pricing");
const { asyncHandler, validate, rateLimit } = require("../middleware");
const z = require("../middleware/validate").z;
const DepositsConfig = require("../services/Config").data.deposits;

// Creating a deposit writes a ledger row and, for invoices, calls an external
// payment provider, so it is limited per user. Quotes are cheap but are
// requested on every keystroke in the deposit form.
const depositLimiter = rateLimit({ name: 'deposit', windowMs: 60_000, max: 6 });
const quoteLimiter = rateLimit({ name: 'quote', windowMs: 60_000, max: 120 });
const withdrawLimiter = rateLimit({ name: 'withdraw', windowMs: 60_000, max: 6 });

const balanceAmountSchema = z.coerce.number().positive().max(DepositsConfig.maxBalanceAmount);

const amountSchema = z.object({
  value: z.coerce.number().positive(),
});

// A request without `method` is a TON withdrawal, as before methods existed.
const withdrawSchema = z.object({
  body: z.preprocess(
    (body) => (body && typeof body === 'object' && !body.method ? { ...body, method: 'ton' } : body),
    z.discriminatedUnion('method', [
      amountSchema.extend({
        method: z.literal('ton'),
        // Optional: TON is paid to the linked wallet; a given address must match it.
        address: z.string().trim().min(16).optional(),
      }),
      amountSchema.extend({
        method: z.literal('cryptobot'),
      }),
      z.object({
        method: z.literal('gift'),
        giftId: z.string().trim().min(1).max(128),
      }),
      z.object({
        method: z.literal('stars'),
        stars: z.coerce.number().int().positive().max(1_000_000),
      }),
    ])
  ),
  params: z.object({}).optional().default({}),
  query: z.object({}).optional().default({}),
});

const withdrawOptionsSchema = z.object({
  body: z.object({}).optional().default({}),
  params: z.object({}).optional().default({}),
  query: z.object({
    value: z.coerce.number().positive().optional(),
  }),
});

const depositInvoiceSchema = z.object({
  body: z.object({
    balanceAmount: balanceAmountSchema,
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
    balanceAmount: balanceAmountSchema,
  }),
  params: z.object({}).optional().default({}),
  query: z.object({}).optional().default({}),
});

const cryptoBotDepositSchema = z.object({
  body: z.object({
    balanceAmount: balanceAmountSchema,
    asset: z.string().trim().min(2).max(10),
  }),
  params: z.object({}).optional().default({}),
  query: z.object({}).optional().default({}),
});

const quoteSchema = z.object({
  body: z.object({}).optional().default({}),
  params: z.object({}).optional().default({}),
  query: z.object({
    balanceAmount: balanceAmountSchema,
  }),
});

router.get("/quote", quoteLimiter, validate(quoteSchema), asyncHandler(async (req, res) => {
  const result = await Pricing.getQuote(req.query.balanceAmount);
  // What a first deposit of this size would bring on top.
  result.first_deposit_bonus = await Transactions.getFirstDepositBonusOffer(req.user.id, req.query.balanceAmount);
  res.status(200).send(result);
}));

router.post("/deposit", depositLimiter, validate(depositInvoiceSchema), asyncHandler(async (req, res) => {
  const result = await TelegramPayments.createTopUpInvoice(req.user, req.body.balanceAmount);
  res.status(200).send(result);
}));

router.post("/wallet/connect", validate(walletConnectSchema), asyncHandler(async (req, res) => {
  const result = await Transactions.connectWallet(req.user.id, req.body);
  res.status(200).send(result);
}));

router.post("/deposit/wallet", depositLimiter, validate(walletDepositSchema), asyncHandler(async (req, res) => {
  const result = await Transactions.createWalletDepositRequest(req.user.id, req.body.balanceAmount);
  res.status(200).send(result);
}));

router.post("/deposit/cryptobot", depositLimiter, validate(cryptoBotDepositSchema), asyncHandler(async (req, res) => {
  const result = await CryptoBotPayments.createDepositInvoice(req.user.id, req.body.balanceAmount, req.body.asset);
  res.status(200).send(result);
}));

// Deposit by gift: the account to send a collectible to and what each
// accepted collection is credited with.
// USDT straight from an exchange to the player's own address
// (services/ChainDeposits): the networks on offer, and the address.
const chainAddressSchema = z.object({
  body: z.object({ network: z.enum(['bsc', 'tron']) }),
  params: z.object({}).optional().default({}),
  query: z.object({}).optional().default({}),
});

router.get("/deposit/chain", quoteLimiter, asyncHandler(async (_req, res) => {
  res.status(200).send(require("../services/ChainDeposits").options());
}));

router.post("/deposit/chain/address", depositLimiter, validate(chainAddressSchema), asyncHandler(async (req, res) => {
  const address = await require("../services/ChainDeposits").addressFor(req.user.id, req.body.network);
  res.status(200).send(address);
}));

router.get("/deposit/gift", quoteLimiter, asyncHandler(async (_req, res) => {
  res.status(200).send(await require("../services/GiftMarket").getDepositInfo());
}));

// The collectibles on the player's Telegram profile, priced as a deposit.
router.get("/deposit/gift/mine", quoteLimiter, asyncHandler(async (req, res) => {
  res.status(200).send(await require("../services/GiftMarket").getPlayerDepositGifts(req.user));
}));

// The models of one market collection, for a gift withdrawal.
// ?collection=market-<collection id>
const marketGiftsSchema = z.object({
  body: z.object({}).optional().default({}),
  params: z.object({}).optional().default({}),
  query: z.object({
    collection: z.string().regex(/^market-\d{1,32}$/),
  }),
});

router.get("/withdraw/market-gifts", quoteLimiter, validate(marketGiftsSchema), asyncHandler(async (req, res) => {
  const gifts = await require("../services/GiftMarket").modelsForPlayers(req.query.collection);
  res.status(200).send({ gifts });
}));

router.get("/withdraw/options", quoteLimiter, validate(withdrawOptionsSchema), asyncHandler(async (req, res) => {
  const result = await Transactions.getWithdrawOptions(req.user.id, req.query.value);
  res.status(200).send(result);
}));

router.post("/withdraw", withdrawLimiter, validate(withdrawSchema), asyncHandler(async (req, res) => {
  const result = await Transactions.withdrawRequest(req.user.id, req.body);
  res.status(200).send(result);
}));

// There are no transfers between players: they would let one person gather
// the balances of several accounts in one.

router.get("/history", asyncHandler(async (req, res) => {
  const result = await Transactions.getTransactions(req.user.id);
  res.status(200).send(result);
}));

module.exports = router;
