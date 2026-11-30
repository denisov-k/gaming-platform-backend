let router = require("express").Router();
const Transactions = require("../controllers/Transactions");
const Users = require("../controllers/Users");
const GiftStock = require("../services/GiftStock");
const GiftMarket = require("../services/GiftMarket");
const DemoStats = require("../services/DemoStats");
const TrafficStats = require("../services/TrafficStats");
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

// price: manual price in balance units; null returns the gift to market pricing.
const giftPriceSchema = z.object({
  body: z.object({
    id: z.coerce.number().int().positive(),
    price: z.union([z.coerce.number().positive().max(1000000), z.null()]),
  }),
  params: z.object({}).optional().default({}),
  query: z.object({}).optional().default({}),
});

const updateUserSchema = z.object({
  body: z.object({
    user_id: z.coerce.number().int().positive(),
    name: z.string().optional(),
    password: z.string().optional(),
    referrer_id: z.coerce.number().int().positive().optional(),
    rakeback: z.coerce.number().min(0).max(100).optional(),
    agency: z.coerce.number().min(0).max(100).optional(),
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


// A withdrawal whose payout outcome is unknown ("processing"): look it up,
// then record what happened. outcome: "sent" | "not_sent".
const resolveWithdrawSchema = z.object({
  body: z.object({
    id: z.coerce.number().int().positive(),
    outcome: z.enum(['sent', 'not_sent']),
  }),
  params: z.object({}).optional().default({}),
  query: z.object({}).optional().default({}),
});

router.post("/transactions/check", validate(executeTransactionSchema), asyncHandler(async (req, res) => {
  res.status(200).send(await Transactions.checkWithdrawPayout(req.body.id));
}));

router.post("/transactions/resolve", validate(resolveWithdrawSchema), asyncHandler(async (req, res) => {
  const result = await Transactions.resolveWithdraw(req.body.id, req.body.outcome, req.user.id);
  res.status(200).send(result);
}));

const withdrawalsSchema = z.object({
  body: z.object({}).optional().default({}),
  params: z.object({}).optional().default({}),
  query: z.object({
    status: z.enum(['pending', 'processing', 'completed', 'rejected', 'all']).optional().default('pending'),
    limit: z.coerce.number().int().min(1).max(500).optional().default(100),
  }),
});

router.get("/withdrawals", validate(withdrawalsSchema), asyncHandler(async (req, res) => {
  res.status(200).send(await Transactions.listWithdrawals(req.query));
}));

router.get("/transactions/history", asyncHandler(async (_req, res) => {
  const result = await Transactions.getAllTransactions();
  res.status(200).send(result);
}));


// ---- Stock of collectible gifts (Telegram Business account) ----

router.get("/gifts", asyncHandler(async (_req, res) => {
  const connection = await GiftStock.getConnection();

  res.status(200).send({
    connection: connection
      ? {
        connected: Boolean(connection.is_enabled),
        source: connection.source,
        username: connection.username || null,
        rights: connection.rights || null,
      }
      : { connected: false },
    gifts: await GiftStock.listForAdmin(),
  });
}));

router.post("/gifts/sync", asyncHandler(async (_req, res) => {
  const summary = await GiftStock.sync();
  res.status(200).send({ ...summary, gifts: await GiftStock.listForAdmin() });
}));

router.post("/gifts/prices/refresh", asyncHandler(async (_req, res) => {
  const summary = await GiftStock.refreshMarketPrices();
  res.status(200).send({ ...summary, gifts: await GiftStock.listForAdmin() });
}));

router.post("/gifts/price", validate(giftPriceSchema), asyncHandler(async (req, res) => {
  const gift = await GiftStock.setPrice(req.body.id, req.body.price);
  res.status(200).send({ id: gift.id, name: gift.name, price: gift.price, status: gift.status });
}));

// ---- Gift deposits and withdrawals through Telegram's market ----

// The account, its Stars, the rates, the accepted collections and the gifts
// received.
router.get("/gift-market", asyncHandler(async (_req, res) => {
  res.status(200).send(await GiftMarket.getStatus());
}));

// Collections are not edited by hand: every one on the market is accepted
// (GIFT_MARKET_ALL_COLLECTIONS), with prices from the market.

router.post("/gift-market/floors/refresh", asyncHandler(async (_req, res) => {
  await GiftMarket.refreshFloors();
  res.status(200).send(await GiftMarket.getStatus());
}));

// Credits a held gift to its sender at the current price.
router.post("/gift-market/gifts/credit", validate(executeTransactionSchema), asyncHandler(async (req, res) => {
  await GiftMarket.creditHeldGift(req.body.id, req.user?.id || null);
  res.status(200).send(await GiftMarket.getStatus());
}));

// Crash demo mode: demo players and how many went on to deposit.
// ?days=30 (1..365), ?details=1 adds one row per player.
const demoStatsSchema = z.object({
  body: z.object({}).optional().default({}),
  params: z.object({}).optional().default({}),
  query: z.object({
    days: z.coerce.number().int().min(1).max(365).optional().default(30),
    details: z.enum(['0', '1']).optional().default('0'),
  }),
});

router.get("/demo-stats", validate(demoStatsSchema), asyncHandler(async (req, res) => {
  const report = await DemoStats.getReport({
    days: req.query.days,
    details: req.query.details === '1',
  });
  res.status(200).send(report);
}));

// Traffic sources: sign-ups, players, deposits and withdrawals of the accounts
// created in the last ?days=30 (1..365), by the source tag of their link.
const trafficStatsSchema = z.object({
  body: z.object({}).optional().default({}),
  params: z.object({}).optional().default({}),
  query: z.object({
    days: z.coerce.number().int().min(1).max(365).optional().default(30),
  }),
});

router.get("/traffic-stats", validate(trafficStatsSchema), asyncHandler(async (req, res) => {
  res.status(200).send(await TrafficStats.getReport({ days: req.query.days }));
}));

// Stars for the gift market account (services/StarsTreasury): the state, a
// price for an order, paying a priced order, and checking an unclear one.
const starsQuoteSchema = z.object({
  body: z.object({ stars: z.coerce.number().int().min(50).max(1000000) }),
  params: z.object({}).optional().default({}),
  query: z.object({}).optional().default({}),
});
const starsTopupSchema = z.object({
  body: z.object({ id: z.coerce.number().int().positive() }),
  params: z.object({}).optional().default({}),
  query: z.object({}).optional().default({}),
});

router.get("/stars", asyncHandler(async (_req, res) => {
  res.status(200).send(await require("../services/StarsTreasury").status());
}));

router.post("/stars/quote", validate(starsQuoteSchema), asyncHandler(async (req, res) => {
  res.status(200).send(await require("../services/StarsTreasury").quote(req.body.stars, req.user.id));
}));

router.post("/stars/pay", validate(starsTopupSchema), asyncHandler(async (req, res) => {
  res.status(200).send(await require("../services/StarsTreasury").pay(req.body.id, req.user.id));
}));

router.post("/stars/refresh", validate(starsTopupSchema), asyncHandler(async (req, res) => {
  res.status(200).send(await require("../services/StarsTreasury").refresh(req.body.id));
}));

// Product analytics for the last ?days=30 (1..365): activity, returns,
// the way to the first deposit, money by day, the bot, events.
router.get("/analytics", validate(trafficStatsSchema), asyncHandler(async (req, res) => {
  res.status(200).send(await require("../services/Analytics").report({ days: req.query.days }));
}));

router.get("/users/list",asyncHandler(async (req, res) => {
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
