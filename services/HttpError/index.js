class AppError extends Error {
  constructor(status, message, details = null) {
    super(message);
    this.name = 'AppError';
    this.status = status;
    this.details = details;
  }

  static badRequest(message, details = null) {
    return new AppError(400, message, details);
  }

  static unauthorized(message, details = null) {
    return new AppError(401, message, details);
  }

  static forbidden(message, details = null) {
    return new AppError(403, message, details);
  }

  static notFound(message, details = null) {
    return new AppError(404, message, details);
  }

  static conflict(message, details = null) {
    return new AppError(409, message, details);
  }

  static tooManyRequests(message, details = null) {
    return new AppError(429, message, details);
  }

  static serviceUnavailable(message, details = null) {
    return new AppError(503, message, details);
  }
}

module.exports = AppError;
