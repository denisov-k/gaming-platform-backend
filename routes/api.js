let router = require("express").Router();

const API = require("../controllers/API");
const { asyncHandler, validate, requireGameApiKey } = require("../middleware");
const z = require("../middleware/validate").z;

// The player is named either by the game token from the game link (when the
// player joins) or, for the rest of the session, by their platform user id:
// the token expires after 15 minutes, a game session lasts longer.
const playerRef = {
  token: z.string().min(1).optional(),
  user_id: z.coerce.number().int().positive().optional(),
};
const namesPlayer = (value) => Boolean(value.token || value.user_id);

const identifySchema = z.object({
  body: z.object({}).optional().default({}),
  params: z.object({}).optional().default({}),
  query: z.object(playerRef).refine(namesPlayer, { message: 'token or user_id is required' }),
});

// reference: unique tag of the operation ("crash:bet:42"); a repeated call
// with it is applied once. reverses: for a "return", the reference of the bet
// being refunded - nothing is credited if that bet was never charged.
const reference = z.string().regex(/^[A-Za-z0-9:_-]{1,100}$/);

const transactionSchema = z.object({
  body: z.object({
    ...playerRef,
    type: z.enum(['purchase', 'return', 'win', 'rake']),
    value: z.coerce.number().positive(),
    reference: reference.optional(),
    reverses: reference.optional(),
  }).refine(namesPlayer, { message: 'token or user_id is required' }),
  params: z.object({}).optional().default({}),
  query: z.object({}).optional().default({}),
});

// Every route here is server-to-server: game servers only.
router.use(requireGameApiKey);

router.get("/identify", validate(identifySchema), asyncHandler(async (req, res) => {
  await API.identify(req, res);
}));

router.post("/transaction", validate(transactionSchema), asyncHandler(async (req, res) => {
  await API.transaction(req, res);
}));

module.exports = router;
