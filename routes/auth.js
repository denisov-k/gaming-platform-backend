let router = require("express").Router();

const Auth = require("../controllers/Auth");
const { requireAuth, asyncHandler, validate } = require('../middleware');
const z = require("../middleware/validate").z;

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

const resetSchema = z.object({
  body: Auth.schemas.passwordResetSchema,
  params: z.object({}).optional().default({}),
  query: z.object({}).optional().default({}),
});

router.post("/sign_up", validate(signUpSchema), asyncHandler(async (req, res) => {
  await Auth.signUp(req, res);
}));

router.post("/sign_in", validate(signInSchema), asyncHandler(async (req, res) => {
  await Auth.signIn(req, res);
}));

router.post("/telegram", validate(telegramSchema), asyncHandler(async (req, res) => {
  await Auth.telegram(req, res);
}));

router.post("/reset", validate(resetSchema), asyncHandler(async (req, res) => {
  await Auth.reset(req, res);
}));

/*
    router.post("/recovery", (req, res) => {

    })
 */

router.use(requireAuth);

router.get("/identify", asyncHandler(async (req, res) => {
  await Auth.identify(req, res);
}));

router.post("/sign_out", asyncHandler(async (req, res) => {
  await Auth.signOut(req, res);
}));

module.exports = router;
