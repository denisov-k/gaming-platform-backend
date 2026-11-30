let router = require("express").Router();
const Analytics = require("../services/Analytics");
const { asyncHandler, validate, rateLimit } = require("../middleware");
const z = require("../middleware/validate").z;

// A busy session sends a batch every few seconds; far more is not a player.
const eventsLimiter = rateLimit({ name: 'analytics', windowMs: 60_000, max: 60 });

const eventsSchema = z.object({
  body: z.object({
    events: z.array(z.object({
      name: z.string().max(48),
      source: z.string().max(16).optional(),
      props: z.record(z.any()).optional(),
    })).max(20),
  }),
  params: z.object({}).optional().default({}),
  query: z.object({}).optional().default({}),
});

// Product events from the apps (see services/Analytics for the list).
router.post("/events", eventsLimiter, validate(eventsSchema), asyncHandler(async (req, res) => {
  const stored = await Analytics.trackClient(req.user.id, req.body.events);
  res.status(200).send({ stored });
}));

module.exports = router;
