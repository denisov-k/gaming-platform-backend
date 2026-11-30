// CCPayment (ccpayment.com, API v2), "permanent address" mode: every player
// gets one address per chain (referenceId = the player), payments land on
// our merchant balance at CCPayment and are announced by a DirectDeposit
// webhook. Nothing is credited on a webhook's word: every payment is read
// back with a signed getAppDepositRecord call first.
//
// Requests: POST https://ccpayment.com/ccpayment/v2/<method>, headers Appid,
// Timestamp (10-digit) and Sign = hex HMAC-SHA256(appSecret, appId +
// timestamp + body). Answers: { code: 10000, msg, data }.
const crypto = require('crypto');
const axios = require('axios');

class CCPaymentError extends Error {
  constructor(code, message) {
    super(message || `CCPayment error ${code}`);
    this.code = code;
  }
}

// What a webhook or request body must be signed with.
function signOf({ appId, appSecret, timestamp, body }) {
  return crypto.createHmac('sha256', appSecret).update(`${appId}${timestamp}${body || ''}`).digest('hex');
}

class CCPaymentClient {
  // http: an axios-like instance (tests pass their own).
  constructor({ appId, appSecret, baseUrl, http }) {
    this.appId = appId;
    this.appSecret = appSecret;
    this.baseUrl = String(baseUrl || 'https://ccpayment.com/ccpayment/v2').replace(/\/+$/, '');
    this.http = http || axios.create({ timeout: 30_000 });
    this.coinsCache = null;
  }

  configured() {
    return Boolean(this.appId && this.appSecret);
  }

  async call(method, payload = {}) {
    const body = JSON.stringify(payload);
    const timestamp = String(Math.floor(Date.now() / 1000));
    const response = await this.http.request({
      method: 'post',
      url: `${this.baseUrl}/${method}`,
      data: body,
      headers: {
        'Content-Type': 'application/json',
        Appid: this.appId,
        Timestamp: timestamp,
        Sign: signOf({ appId: this.appId, appSecret: this.appSecret, timestamp, body }),
      },
      transformRequest: [(data) => data],
    });
    const answer = response.data || {};
    if (answer.code !== 10000) throw new CCPaymentError(answer.code, answer.msg);
    return answer.data || {};
  }

  // The player's permanent address on `chain` ("TRX"...): { address, memo }.
  async depositAddress(referenceId, chain) {
    return this.call('getOrCreateAppDepositAddress', { referenceId, chain });
  }

  // One payment, as CCPayment recorded it (null if unknown).
  async depositRecord(recordId) {
    const data = await this.call('getAppDepositRecord', { recordId: String(recordId) });
    return data.record || null;
  }

  // Payments on `chain` since `startAt` (unix seconds), oldest pages first.
  async depositRecords({ chain, startAt, nextId, limit = 100 }) {
    const data = await this.call('getAppDepositRecordList', {
      chain,
      ...(startAt ? { startAt } : {}),
      ...(nextId ? { nextId } : {}),
      limit,
    });
    return { records: data.records || [], nextId: data.nextId || null };
  }

  // A deposit address flagged as risky is released; the next request
  // makes a new one.
  async unbindAddress(chain, address) {
    return this.call('addressUnbinding', { chain, address });
  }

  // { coinId, minimum } of `symbol` on `chain` (cached for an hour).
  async coinOn(symbol, chain) {
    if (!this.coinsCache || Date.now() - this.coinsCache.at > 3_600_000) {
      const data = await this.call('getCoinList', {});
      this.coinsCache = { at: Date.now(), coins: data.coins || [] };
    }
    const coin = this.coinsCache.coins.find((item) => String(item.symbol).toUpperCase() === symbol.toUpperCase() && item.networks?.[chain]);
    if (!coin) return null;
    const network = coin.networks[chain];
    return {
      coinId: Number(coin.coinId),
      minimum: Number(network.minimumDepositAmount) || 0,
      canDeposit: network.canDeposit !== false,
    };
  }
}

module.exports = { CCPaymentClient, CCPaymentError, signOf };
