// Fragment Stars API (fragment-api.space): buys Stars on Fragment for a
// username. No API key; the service signs the payment itself, so every
// purchase carries the seed of the wallet it pays from. Only the separate
// payment wallet (STARS_PAYMENT_WALLET_MNEMONIC) is ever given to it, never
// the treasury.
//
//   GET  /api/v1/prices            prices per Star, in GRAM and in USDT
//   POST /api/v1/wallet/resolve    checks the service finds our wallet
//   POST /api/v1/stars/buy         queues a purchase -> request_id
//   GET  /api/v1/queue/{id}        queued | processing | completed |
//                                  failed | timeout
const axios = require('axios');

// An error from the service, with its code (INSUFFICIENT_BALANCE, ...).
class StarsApiError extends Error {
  constructor(code, message, details = {}) {
    super(message || code);
    this.code = code;
    Object.assign(this, details);
  }
}

// The service's form of a seed: Base64 of the words.
const seedOf = (mnemonic) => Buffer.from(String(mnemonic).trim().split(/\s+/).join(' '), 'utf8').toString('base64');

class StarsApiClient {
  // http: an axios-like instance (tests pass their own).
  constructor({ baseUrl, http }) {
    this.baseUrl = String(baseUrl).replace(/\/+$/, '');
    this.http = http || axios.create({ timeout: 60_000 });
  }

  async request(method, path, data) {
    try {
      const response = await this.http.request({ method, url: `${this.baseUrl}${path}`, data, headers: { 'Content-Type': 'application/json' } });
      const body = response.data;
      if (body && body.success === false) {
        throw new StarsApiError(body.error?.error_code || 'FAILED', body.error?.message || 'The service refused', { status: response.status, answered: true });
      }
      return body;
    } catch (error) {
      if (error instanceof StarsApiError) throw error;
      const body = error.response?.data || {};
      throw new StarsApiError(
        body.error?.error_code || (error.response ? `HTTP_${error.response.status}` : 'NETWORK'),
        body.error?.message || error.message,
        {
          status: error.response?.status ?? null,
          // The service answered (with an error) rather than not at all.
          answered: Boolean(error.response),
          retryAfter: Number(error.response?.headers?.['retry-after']) || null,
        }
      );
    }
  }

  // { tonPerStar, usdtPerStar, commission (0.0025), validUntil (ms) }
  async prices() {
    const body = await this.request('get', '/api/v1/prices');
    const stars = body.stars || {};
    const tonPerStar = Number(stars.price_per_star_ton);
    const usdtPerStar = Number(stars.price_per_star_usdt_ton);
    const commission = Number(body.commission_rate_no_kyc) / 100;
    if (!(tonPerStar > 0) || !(usdtPerStar > 0) || !(commission >= 0)) {
      throw new StarsApiError('NO_PRICE', 'The service gave no price');
    }
    const validUntil = Date.parse(body.cache_expires_at) || Date.now() + 5 * 60_000;
    return { tonPerStar, usdtPerStar, commission, validUntil };
  }

  // That the service derives the same wallet from the seed as we do.
  async resolveWallet({ mnemonic, address }) {
    return this.request('post', '/api/v1/wallet/resolve', { seed: seedOf(mnemonic), wallet_address: address });
  }

  // Queues a purchase: { request_id, ... }.
  async buyStars({ username, amount, mnemonic, address, paymentMethod }) {
    const body = await this.request('post', '/api/v1/stars/buy', {
      username: `@${String(username).replace(/^@/, '')}`,
      amount,
      seed: seedOf(mnemonic),
      wallet_address: address,
      payment_method: paymentMethod,
    });
    return body.data || {};
  }

  // { status, result, error }
  async queue(requestId) {
    const body = await this.request('get', `/api/v1/queue/${encodeURIComponent(requestId)}`);
    return body.data || {};
  }
}

module.exports = { StarsApiClient, StarsApiError, seedOf };
