// Stars for the gift market account. Two sellers (STARS_TREASURY_PROVIDER):
//   fragment-api        Fragment API, paid in GRAM, signed by the treasury
//                       (services/TonTreasury, W5 wallet) - this file
//   fragment-stars-api  Fragment Stars API, paid in USDT or GRAM from a
//                       separate payment wallet - see ./starsApiFlow.js
//
// Two steps, both started by an admin:
//   quote(stars) - the service prices an order; the payment it asks for is
//                  checked (addresses, amount, fee, price per Star) and kept
//   pay(id)      - the same checked payment is signed and sent, within the
//                  per-order and per-day limits; one payment at a time
//
// A payment whose outcome is unclear (no answer after it was sent) is marked
// "unknown" and never paid again automatically: refresh(id) asks the service
// what became of it.
const crypto = require('crypto');
const { Op } = require('sequelize');

const Config = require('../Config');
const Storage = require('../Storage');
const Audit = require('../Audit');
const AppError = require('../HttpError');
const TonTreasury = require('../TonTreasury');
const { FragmentClient, FragmentApiError, verifyPayment } = require('./fragmentClient');
const StarsApi = require('./starsApiFlow');

const StarsTopup = Storage.db.starsTopup;
const AppState = Storage.db.appState;
const sequelize = Storage.db.sequelize;

const AUTH_STATE_KEY = 'fragment_api.auth';
// Payment outcomes that mean nothing left the wallet.
// INVALID_SIGNED_MESSAGE: the service refused our signed message before
// broadcasting it.
const NOTHING_SENT = new Set(['TRANSFER_FAILED', 'INSUFFICIENT_BALANCE', 'ORDER_EXPIRED', 'TRANSFER_NOT_SENT', 'UNTRUSTED_PAYMENT', 'ORDER_NOT_POSSIBLE', 'INVALID_SIGNED_MESSAGE', 'INVALID_BOC']);
const SPENDING = ['paying', 'success', 'unknown'];

const settings = () => Config.data.starsTreasury;

function serialize(row) {
  const payment = row.payment || {};
  return {
    id: row.id,
    stars: row.stars,
    recipient: row.recipient,
    status: row.status,
    ton_cost: row.ton_cost !== null && row.ton_cost !== undefined ? Number(row.ton_cost) : null,
    ton_per_star: row.ton_cost ? Number(row.ton_cost) / row.stars : null,
    usdt_cost: row.usdt_cost !== null && row.usdt_cost !== undefined ? Number(row.usdt_cost) : null,
    usdt_per_star: payment.usdt_per_star ?? null,
    commission_ton: payment.commission_ton ?? null,
    provider: row.provider,
    fee_percent: payment.fee_percent ?? null,
    valid_until: row.valid_until,
    provider_order_id: row.provider_order_id,
    tx_hash: row.tx_hash,
    stars_before: row.stars_before,
    stars_after: row.stars_after,
    error: row.error,
    created_at: row.createdAt,
    paid_at: row.paid_at,
  };
}

class StarsTreasuryService {
  constructor() {
    this.client = null;
    this.paying = false;
    // Fragment Stars API: its client and the wallets (overridable in tests).
    this.starsApiClient = null;
    this.wallets = null;
    // Overridable in tests: reads the wallet's seqno and balance.
    this.chain = {
      async open() {
        const client = TonTreasury.client();
        const { wallet } = await TonTreasury.open();
        const contract = client.open(wallet);
        return {
          seqno: () => TonTreasury.withRetry(() => contract.getSeqno()),
          balance: async () => Number(await TonTreasury.withRetry(() => client.getBalance(wallet.address))) / 1e9,
        };
      },
    };
  }

  settings() {
    return settings();
  }

  model() {
    return StarsTopup;
  }

  // Runs later, in the background (tests run it themselves).
  later(task, ms) {
    setTimeout(() => Promise.resolve().then(task).catch(() => undefined), ms).unref?.();
  }

  provider() {
    return settings().provider === StarsApi.PROVIDER ? StarsApi.PROVIDER : 'fragment-api';
  }

  fragment() {
    if (!this.client) {
      this.client = new FragmentClient({
        baseUrl: settings().baseUrl,
        treasury: TonTreasury,
        store: {
          get: async () => (await AppState.findByPk(AUTH_STATE_KEY))?.value || null,
          set: async (value) => {
            if (value) await AppState.upsert({ key: AUTH_STATE_KEY, value });
            else await AppState.destroy({ where: { key: AUTH_STATE_KEY } });
          },
        },
      });
    }
    return this.client;
  }

  // The checks for a payment request, with the current TON price.
  async limits() {
    const s = settings();
    return { maxTonPerOrder: s.maxTonPerOrder, maxFeePercent: s.maxFeePercent, maxUsdPerStar: s.maxUsdPerStar, tonUsd: await this.tonUsd() };
  }

  // TON's price in dollars (services/Pricing), or null. Overridable in tests.
  async tonUsd() {
    const Pricing = require('../Pricing');
    // The free price API refuses now and then: one more try a second later.
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const rates = await Pricing.getMarketRatesOrNull().catch(() => null);
      const usd = rates?.assets?.TON?.usd;
      if (usd > 0) return usd;
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
    return null;
  }

  // Limits as shown on the admin page (no price lookup).
  shownLimits() {
    const s = settings();
    return { maxTonPerOrder: s.maxTonPerOrder, maxFeePercent: s.maxFeePercent, maxUsdPerStar: s.maxUsdPerStar };
  }

  // Why a purchase cannot be made now, or null.
  async blocker() {
    if (!settings().enabled) return 'Stars purchases are switched off (STARS_TREASURY_ENABLED)';
    if (!settings().recipient) return 'No recipient (STARS_TREASURY_RECIPIENT)';
    if (this.provider() === StarsApi.PROVIDER) return StarsApi.blocker(this);
    // Fragment API signs in v4r2 and W5 wallets only.
    if (!['v4', 'v5r1'].includes(TonTreasury.version())) return 'The treasury is not a v4 or W5 wallet (TON_WALLET_VERSION=v4 or v5r1)';
    return null;
  }

  async marketStars() {
    try {
      const GiftMarket = require('../GiftMarket');
      return GiftMarket.isEnabled() ? await GiftMarket.client.starsBalance() : null;
    } catch (_error) {
      return null;
    }
  }

  // What approving the waiting gift withdrawals may cost, in Stars (the most
  // each may cost).
  async starsNeeded() {
    const [[row]] = await sequelize.query(
      `SELECT COALESCE(SUM(("reason_data"->>'market_max_stars')::int), 0)::int AS "stars", COUNT(*)::int AS "requests"
         FROM "transactions"
        WHERE "reason" = 'withdraw' AND "reason_data"->>'gift_source' = 'market'
          AND COALESCE("reason_data"->>'status', 'pending') = 'pending';`
    );
    return row;
  }

  async spentToday() {
    const rows = await StarsTopup.findAll({
      where: { status: SPENDING, createdAt: { [Op.gte]: new Date(Date.now() - 86_400_000) } },
    });
    return rows.reduce((sum, row) => sum + Number(row.ton_cost || 0), 0);
  }

  async status() {
    const s = settings();
    const provider = this.provider();
    let address = null;
    let balance = null;
    let usdt = null;
    try {
      address = await TonTreasury.address();
      if (provider === StarsApi.PROVIDER) {
        ({ gram: balance, usdt } = await StarsApi.wallets(this).balances(address));
      } else {
        balance = await (await this.chain.open()).balance();
      }
    } catch (_error) {
      // The balance is shown as unknown.
    }

    const topups = await StarsTopup.findAll({ order: [['id', 'DESC']], limit: 20 });
    return {
      enabled: s.enabled,
      provider,
      blocker: await this.blocker(),
      wallet: { version: TonTreasury.version(), address, balance_ton: balance, balance_usdt: usdt, watched: await TonTreasury.watchedAddresses().catch(() => []) },
      payer: provider === StarsApi.PROVIDER ? await StarsApi.payerStatus(this) : null,
      recipient: s.recipient || null,
      stars: await this.marketStars(),
      needed: await this.starsNeeded(),
      limits: { ...this.shownLimits(), maxTonPerDay: s.maxTonPerDay, minStars: s.minStars, maxStars: s.maxStars },
      spent_today_ton: Math.round((await this.spentToday()) * 1e4) / 1e4,
      topups: topups.map(serialize),
    };
  }

  // Step 1: a priced order, checked, not paid.
  // options.recipient: another @username than the market account's (a
  // player's Stars withdrawal).
  async quote(stars, adminId = null, options = {}) {
    const blocker = await this.blocker();
    if (blocker) throw AppError.conflict(blocker);
    const s = settings();
    const amount = Number(stars);
    if (!Number.isInteger(amount) || amount < s.minStars || amount > s.maxStars) {
      throw AppError.badRequest(`Stars: a whole number from ${s.minStars} to ${s.maxStars}`);
    }

    const row = await StarsTopup.create({
      stars: amount,
      recipient: String(options.recipient || s.recipient).replace(/^@/, ''),
      status: 'quoted',
      idempotency_key: `topup-${crypto.randomUUID()}`,
      requested_by: adminId,
      provider: this.provider(),
    });

    if (row.provider === StarsApi.PROVIDER) {
      try {
        await StarsApi.quote(this, row);
        Audit.log('stars_treasury.quoted', null, { id: row.id, provider: row.provider, stars: amount, usdt: row.usdt_cost !== null ? Number(row.usdt_cost) : null, ton: Number(row.ton_cost), adminId });
        return serialize(row);
      } catch (error) {
        await row.update({ status: 'failed', error: error.message || String(error) });
        Audit.log('stars_treasury.quote_failed', null, { id: row.id, error: error.message || String(error), code: error.code });
        throw error.code ? AppError.conflict(`Fragment Stars API: ${error.message}`, [{ path: 'code', message: error.code }]) : error;
      }
    }

    try {
      const client = this.fragment();
      const [{ order, payment }, config] = await Promise.all([
        client.createStarsOrder({ username: row.recipient, amount, idempotencyKey: row.idempotency_key }),
        client.config(),
      ]);
      const checked = verifyPayment({ order, payment, config, request: { username: row.recipient, amount }, limits: await this.limits() });

      await row.update({
        provider_order_id: String(order.id),
        ton_cost: checked.total.toFixed(9),
        valid_until: new Date(checked.validUntil * 1000),
        payment: { ...payment, fee_percent: Math.round(checked.feePercent * 100) / 100, cost: order.cost },
      });
      Audit.log('stars_treasury.quoted', null, { id: row.id, stars: amount, ton: checked.total, adminId });
      return serialize(row);
    } catch (error) {
      await row.update({ status: 'failed', error: error.message || String(error) });
      Audit.log('stars_treasury.quote_failed', null, { id: row.id, error: error.message || String(error), code: error.code });
      throw error instanceof FragmentApiError ? AppError.conflict(`Fragment API: ${error.message}`, [{ path: 'code', message: error.code }]) : error;
    }
  }

  // Step 2: pay a quote. Refused when expired, over the daily limit, or while
  // another payment is in progress.
  async pay(id, adminId = null) {
    const blocker = await this.blocker();
    if (blocker) throw AppError.conflict(blocker);
    if (this.paying) throw AppError.conflict('Another Stars payment is in progress');
    this.paying = true;

    try {
      const row = await sequelize.transaction(async (transaction) => {
        const locked = await StarsTopup.findByPk(id, { transaction, lock: transaction.LOCK.UPDATE });
        if (!locked) throw AppError.notFound('No such top-up');
        if (locked.status !== 'quoted') throw AppError.conflict(`The top-up is ${locked.status}`);
        if (locked.provider !== this.provider()) throw AppError.conflict('This price is from another seller: get a new one');
        if (!locked.valid_until || new Date(locked.valid_until).getTime() < Date.now() + 15_000) {
          await locked.update({ status: 'expired' }, { transaction });
          throw AppError.conflict('The price has expired: get a new one');
        }
        const busy = await StarsTopup.count({ where: { status: 'paying' }, transaction });
        if (busy) throw AppError.conflict('Another Stars payment is in progress');
        const spent = await this.spentToday();
        if (spent + Number(locked.ton_cost) > settings().maxTonPerDay) {
          throw AppError.conflict(`The daily limit of ${settings().maxTonPerDay} TON would be passed (${spent.toFixed(2)} TON spent)`);
        }
        await locked.update({ status: 'paying', paid_by: adminId, paid_at: new Date() }, { transaction });
        return locked;
      });

      if (row.provider === StarsApi.PROVIDER) {
        await StarsApi.pay(this, row, adminId);
        return serialize(row);
      }

      // Checked again right before signing: nothing else is ever signed.
      const client = this.fragment();
      const config = await client.config();
      const checked = verifyPayment({
        order: { product: 'stars', amount: row.stars, username: row.recipient, cost: row.payment.cost, valid_until: row.payment.valid_until },
        payment: row.payment,
        config,
        request: { username: row.recipient, amount: row.stars },
        limits: await this.limits(),
      });

      const starsBefore = await this.marketStars();
      await row.update({ stars_before: starsBefore });

      let boc;
      try {
        const chain = await this.chain.open();
        const seqno = await chain.seqno();
        boc = await client.signPayment({ payment: row.payment, seqno, validUntil: checked.validUntil });
      } catch (error) {
        // Nothing was sent yet.
        await row.update({ status: 'failed', error: error.message || String(error) });
        throw error;
      }

      try {
        const result = await client.submit(row.provider_order_id, boc);
        await row.update({ status: 'success', tx_hash: result.transaction_hash || null, error: null });
        Audit.log('stars_treasury.paid', null, { id: row.id, stars: row.stars, ton: Number(row.ton_cost), adminId });
      } catch (error) {
        const code = error.code || 'UNKNOWN';
        const status = NOTHING_SENT.has(code) ? 'failed' : 'unknown';
        await row.update({ status, error: `${code}: ${error.message || ''}`.trim() });
        Audit.log('stars_treasury.pay_failed', null, { id: row.id, code, status, error: error.message || String(error) });
        throw AppError.conflict(
          status === 'unknown'
            ? 'The payment may have been sent; its outcome is being checked. Do not pay again.'
            : `Fragment API: ${error.message}`,
          [{ path: 'code', message: code }]
        );
      }

      // The Stars usually arrive within a minute or two.
      setTimeout(() => this.recordStarsAfter(row.id).catch(() => undefined), 60_000).unref?.();
      return serialize(row);
    } finally {
      this.paying = false;
    }
  }

  // The status of a purchase ('quoted', 'paying', 'success', ...), or null.
  async statusOf(id) {
    return (await StarsTopup.findByPk(id))?.status ?? null;
  }

  async recordStarsAfter(id) {
    const stars = await this.marketStars();
    if (stars !== null) await StarsTopup.update({ stars_after: stars }, { where: { id } });
  }

  // What became of a payment whose outcome was unclear.
  async refresh(id) {
    const row = await StarsTopup.findByPk(id);
    if (!row) throw AppError.notFound('No such top-up');
    if (!['unknown', 'paying'].includes(row.status) || !row.provider_order_id) return serialize(row);
    if (row.provider === StarsApi.PROVIDER) return serialize(await StarsApi.refresh(this, row));

    const { order } = await this.fragment().getOrder(row.provider_order_id);
    const next = { success: 'success', failed: 'failed' }[order?.status];
    if (next) {
      await row.update({ status: next, error: next === 'failed' ? (order.error || row.error) : null });
      if (next === 'success') await this.recordStarsAfter(row.id);
    }
    return serialize(await row.reload());
  }
}

module.exports = new StarsTreasuryService();
module.exports.serialize = serialize;
