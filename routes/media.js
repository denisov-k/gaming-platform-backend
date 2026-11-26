let router = require("express").Router();
const TelegramPayments = require("../services/TelegramPayments");
const GiftStock = require("../services/GiftStock");
const { asyncHandler, validate, rateLimit } = require("../middleware");
const z = require("../middleware/validate").z;
const AppError = require("../services/HttpError");

// Public pictures. No session is required: <img> requests from the frontend
// origin do not reliably carry the session cookie, and the pictures themselves
// are Telegram's public gift artwork.
const mediaLimiter = rateLimit({ name: 'media', windowMs: 60_000, max: 240 });

const giftImageSchema = z.object({
  body: z.object({}).optional().default({}),
  params: z.object({
    id: z.string().trim().min(1).max(128).regex(/^[\w-]+$/),
  }),
  query: z.object({}).optional().default({}),
});

router.get("/gifts/:id", mediaLimiter, validate(giftImageSchema), asyncHandler(async (req, res) => {
  const GiftMarket = require("../services/GiftMarket");
  const image = GiftStock.isStockGiftId(req.params.id)
    ? await GiftStock.getImage(req.params.id)
    : GiftMarket.isPictureId(req.params.id)
      // A player's gift on the deposit screen.
      ? await GiftMarket.getPicture(req.params.id)
      : await TelegramPayments.getGiftImage(req.params.id);

  if (!image) {
    throw AppError.notFound('Gift image not found');
  }

  res.set('Content-Type', image.contentType);
  res.set('Cache-Control', 'public, max-age=86400');
  res.set('Cross-Origin-Resource-Policy', 'cross-origin');
  res.status(200).send(image.buffer);
}));

module.exports = router;
