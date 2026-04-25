function getClientIp(req) {
  return req?.headers?.['x-forwarded-for'] || req?.socket?.remoteAddress || null;
}

function log(event, req, details = {}) {
  const payload = {
    event,
    at: new Date().toISOString(),
    method: req?.method || null,
    path: req?.originalUrl || req?.url || null,
    userId: req?.user?.id || null,
    sessionId: req?.session?.id || null,
    ip: getClientIp(req),
    ...details
  };

  console.info('[audit]', JSON.stringify(payload));
}

module.exports = {
  log
};
