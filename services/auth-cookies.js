function isSecureCookiesEnabled(req) {
  if (process.env.SESSION_COOKIE_SECURE) {
    return ['1', 'true', 'yes', 'on'].includes(String(process.env.SESSION_COOKIE_SECURE).toLowerCase());
  }

  if (isLocalDevelopmentOrigin(req)) {
    return true;
  }

  if ((process.env.NODE_ENV || 'development') === 'production') {
    return true;
  }

  return Boolean(req?.secure || req?.headers?.['x-forwarded-proto'] === 'https');
}

function buildSessionCookieOptions(expiresAt, secure) {
  return {
    httpOnly: true,
    secure,
    sameSite: secure ? 'None' : 'Lax',
    expires: expiresAt
  };
}

function buildSessionCookieClearOptions(secure) {
  return {
    httpOnly: true,
    secure,
    sameSite: secure ? 'None' : 'Lax',
  };
}

module.exports = {
  isSecureCookiesEnabled,
  buildSessionCookieOptions,
  buildSessionCookieClearOptions
};

function isLocalDevelopmentOrigin(req) {
  const candidates = [
    req?.headers?.origin,
    req?.headers?.referer,
    req?.headers?.host,
  ].filter(Boolean);

  return candidates.some((value) => {
    const normalized = String(value).toLowerCase();
    return normalized.includes('localhost') || normalized.includes('127.0.0.1');
  });
}
