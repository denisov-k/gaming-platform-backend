const Storage = require("../services/Storage");
const User = Storage.db.user;
const Session = Storage.db.session;
const Audit = require("../services/Audit");
const AppError = require("../services/HttpError");
const { buildSessionCookieClearOptions, isSecureCookiesEnabled } = require("../services/auth-cookies");

const requireAuth = async (req, res, next) => {
    try {
      const token = req.cookies.session

      if (!token) {
        Audit.log('auth.missing_session_cookie', req);
        return next(AppError.unauthorized('Authentication required'));
      }

      const session = await Session.findOne({
        where: { token },
        include: { model: User }
      })

      if (!session) {
        Audit.log('auth.invalid_session', req);
        res.clearCookie('session', buildSessionCookieClearOptions(isSecureCookiesEnabled(req)))
        return next(AppError.unauthorized('Invalid session'));
      }

      if (session.expires_at < new Date()) {
        Audit.log('auth.expired_session', req, { sessionId: session.id });
        res.clearCookie('session', buildSessionCookieClearOptions(isSecureCookiesEnabled(req)))
        return next(AppError.unauthorized('Session expired'));
      }

      req.user = {
        id: session.user.id,
        email: session.user.email,
        telegram_id: session.user.telegram_id,
        role_id: session.user.role_id
      }

      req.session = {
        id: session.id,
        token: session.token
      }

      return next()
    } catch (error) {
      Audit.log('auth.middleware_error', req, { error: error.message });
      return next(new AppError(500, 'Failed to validate session'));
    }

}

const requireAdmin = async (req, _res, next) => {

  if (!req.user) {
    return next(AppError.unauthorized('Authentication required'));
  }

  if (req.user.role_id !== 3) {
    Audit.log('auth.forbidden_admin', req, { roleId: req.user.role_id });
    return next(AppError.forbidden('Not allowed'));
  }

  return next()
}

module.exports = { requireAuth, requireAdmin };
