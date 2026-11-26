let router = require("express").Router();

const Auth = require("../controllers/Auth");
const { requireAuth, asyncHandler, validate, rateLimit } = require('../middleware');
const z = require("../middleware/validate").z;
const Config = require('../services/Config').data;

// Per address, before anything else is done with the request. Wrong
// passwords are also counted per email (see the controller).
const authIpLimiter = rateLimit({
  name: 'auth-ip',
  windowMs: 60_000,
  max: Math.max(1, Number(Config.auth.ipLimitPerMinute) || 20),
  keyBy: (req) => `ip:${req.ip}`,
});

const signUpSchema = z.object({
  body: Auth.schemas.signUpSchema,
  params: z.object({}).optional().default({}),
  query: z.object({}).optional().default({}),
});

const signInSchema = z.object({
  body: Auth.schemas.signInSchema,
  params: z.object({}).optional().default({}),
  query: z.object({}).optional().default({}),
});

const telegramSchema = z.object({
  body: z.object({
    tgData: z.string().min(1),
  }),
  params: z.object({}).optional().default({}),
  query: z.object({}).optional().default({}),
});

router.post("/sign_up", authIpLimiter, validate(signUpSchema), asyncHandler(async (req, res) => {
  await Auth.signUp(req, res);
}));

router.post("/sign_in", authIpLimiter, validate(signInSchema), asyncHandler(async (req, res) => {
  await Auth.signIn(req, res);
}));

router.post("/telegram", authIpLimiter, validate(telegramSchema), asyncHandler(async (req, res) => {
  await Auth.telegram(req, res);
}));

/*
    router.post("/recovery", (req, res) => {

    })
 */

router.use(requireAuth);

router.get("/identify", asyncHandler(async (req, res) => {
  await Auth.identify(req, res);
}));

router.get("/balance", asyncHandler(async (req, res) => {
  await Auth.balance(req, res);
}));

router.post("/sign_out", asyncHandler(async (req, res) => {
  await Auth.signOut(req, res);
}));

module.exports = router;
