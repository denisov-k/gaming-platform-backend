const { z } = require('zod');
const AppError = require('../services/HttpError');

function validate(schema) {
  return function validationMiddleware(req, _res, next) {
    const result = schema.safeParse({
      body: req.body,
      query: req.query,
      params: req.params
    });

    if (!result.success) {
      return next(AppError.badRequest('Validation failed', result.error.errors.map((err) => ({
        path: err.path.join('.'),
        message: err.message
      }))));
    }

    req.body = result.data.body;
    req.query = result.data.query;
    req.params = result.data.params;
    next();
  };
}

validate.z = z;

module.exports = validate;
