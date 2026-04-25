const Audit = require('../services/Audit');
const AppError = require('../services/HttpError');

module.exports = function errorHandler(err, req, res, _next) {
  const status = err instanceof AppError ? err.status : 500;
  const payload = {
    error: err.message || 'Internal server error'
  };

  if (err instanceof AppError && err.details) {
    payload.details = err.details;
  }

  if (status >= 500) {
    Audit.log('http.unhandled_error', req, { error: err.message });
    console.error(err);
  }

  res.status(status).json(payload);
};
