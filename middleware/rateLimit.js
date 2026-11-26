const AppError = require('../services/HttpError');

// Fixed-window limiter kept in process memory. Counters are per instance and
// reset on restart, which is enough while the backend runs as one process;
// move the counters to shared storage before running several instances.
function rateLimit({ windowMs, max, name = 'default', keyBy } = {}) {
  if (!Number.isFinite(windowMs) || windowMs <= 0 || !Number.isFinite(max) || max <= 0) {
    throw new Error('rateLimit requires positive windowMs and max');
  }

  const hits = new Map();

  const cleanup = setInterval(() => {
    const now = Date.now();

    for (const [key, entry] of hits) {
      if (entry.resetAt <= now) {
        hits.delete(key);
      }
    }
  }, windowMs);

  // Never keep the process (or a test run) alive just for the cleanup timer.
  cleanup.unref();

  return function rateLimitMiddleware(req, res, next) {
    const identity = keyBy ? keyBy(req) : (req.user?.id ? `user:${req.user.id}` : `ip:${req.ip}`);
    const key = `${name}:${identity}`;
    const now = Date.now();
    let entry = hits.get(key);

    if (!entry || entry.resetAt <= now) {
      entry = { count: 0, resetAt: now + windowMs };
      hits.set(key, entry);
    }

    entry.count += 1;

    if (entry.count > max) {
      res.set('Retry-After', String(Math.max(1, Math.ceil((entry.resetAt - now) / 1000))));
      next(AppError.tooManyRequests('Too many requests. Please try again later.'));
      return;
    }

    next();
  };
}

// Counts failures per key (say, wrong passwords per email) within a window
// that starts at the first one. Same in-memory caveat as above. At most
// maxKeys are kept, so a flood of distinct keys cannot use up the memory: the
// oldest are dropped first.
function failureCounter({ windowMs, max, maxKeys = 100_000 } = {}) {
  if (!Number.isFinite(windowMs) || windowMs <= 0 || !Number.isFinite(max) || max <= 0) {
    throw new Error('failureCounter requires positive windowMs and max');
  }

  const failures = new Map();

  const live = (key) => {
    const entry = failures.get(key);

    if (entry && entry.resetAt <= Date.now()) {
      failures.delete(key);
      return null;
    }

    return entry || null;
  };

  const cleanup = setInterval(() => {
    const now = Date.now();

    for (const [key, entry] of failures) {
      if (entry.resetAt <= now) {
        failures.delete(key);
      }
    }
  }, windowMs);

  cleanup.unref();

  return {
    // Seconds until the key may try again, or 0 when it is not blocked.
    blockedFor(key) {
      const entry = live(key);
      return entry && entry.count >= max ? Math.max(1, Math.ceil((entry.resetAt - Date.now()) / 1000)) : 0;
    },
    fail(key) {
      const entry = live(key);

      if (entry) {
        entry.count += 1;
        return;
      }

      if (failures.size >= maxKeys) {
        failures.delete(failures.keys().next().value);
      }

      failures.set(key, { count: 1, resetAt: Date.now() + windowMs });
    },
    reset(key) {
      failures.delete(key);
    },
  };
}

module.exports = rateLimit;
module.exports.failureCounter = failureCounter;
