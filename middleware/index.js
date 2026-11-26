const { requireAuth, requireAdmin } = require("./auth");
const asyncHandler = require("./asyncHandler");
const validate = require("./validate");
const errorHandler = require("./error");
const rateLimit = require("./rateLimit");
const requireGameApiKey = require("./gameApiAuth");

module.exports = {
  requireAuth, requireAdmin, asyncHandler, validate, errorHandler, rateLimit, requireGameApiKey
};
