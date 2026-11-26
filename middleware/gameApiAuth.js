const crypto = require('crypto');

const Config = require('../services/Config');
const Audit = require('../services/Audit');
const AppError = require('../services/HttpError');

const HEADER_NAME = 'x-game-api-key';

// Guards the server-to-server game API (/api/*).
//
// A game token alone is not enough: the platform hands that token to the
// player's browser, so without this check a player could call the API directly
// and credit themselves a "win". Only game servers know the shared key.
//
// The key is read from a header, never from the URL or body, so it does not
// end up in request logs.
function requireGameApiKey(req, _res, next) {
  const expected = String(Config.data.api.gameKey || '');
  const provided = String(req.get(HEADER_NAME) || '');

  if (!expected || !provided || !safeEqual(provided, expected)) {
    Audit.log('api.game_key.denied', req, { provided: Boolean(provided) });
    next(AppError.unauthorized('Invalid game API key'));
    return;
  }

  next();
}

function safeEqual(a, b) {
  // Hash both sides first: timingSafeEqual needs equal lengths, and comparing
  // digests avoids leaking the key length.
  const left = crypto.createHash('sha256').update(a).digest();
  const right = crypto.createHash('sha256').update(b).digest();

  return crypto.timingSafeEqual(left, right);
}

module.exports = requireGameApiKey;
module.exports.HEADER_NAME = HEADER_NAME;
