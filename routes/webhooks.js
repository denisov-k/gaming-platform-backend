// Notifications from payment providers (no session: they come from outside).
// Nothing here is trusted on its own: every payment is read back from the
// provider with a signed request before it is credited.
const router = require("express").Router();
const crypto = require("crypto");
const { asyncHandler } = require("../middleware");
const Audit = require("../services/Audit");
const Config = require("../services/Config");
const { signOf } = require("../services/ChainDeposits/ccpayment");

// CCPayment wants HTTP 200 with "Success" in the body, or it retries.
router.post("/ccpayment", asyncHandler(async (req, res) => {
  const { appId, appSecret } = Config.data.chainDeposits.ccpayment;
  if (!appId || req.get("Appid") !== appId) {
    res.status(401).send("Unknown app");
    return;
  }

  // Their signature is checked and logged; crediting does not depend on it.
  const timestamp = req.get("Timestamp") || "";
  const sign = req.get("Sign") || "";
  const expected = signOf({ appId, appSecret, timestamp, body: req.rawBody ? req.rawBody.toString("utf8") : JSON.stringify(req.body || {}) });
  const signed = sign.length === expected.length && crypto.timingSafeEqual(Buffer.from(sign), Buffer.from(expected));

  const outcome = await require("../services/ChainDeposits").handleCCPaymentWebhook(req.body);
  Audit.log("ccpayment.webhook", req, { type: req.body?.type || null, recordId: req.body?.msg?.recordId || null, signed, outcome });
  res.status(200).type("text/plain").send("Success");
}));

module.exports = router;
