const axios = require('axios');

const Config = require('../Config').data.pricing;
const AppError = require('../HttpError');
const Audit = require('../Audit');
const Money = require('../Money');

const CACHE_TTL_MS = 60_000;
const REQUEST_TIMEOUT_MS = 5_000;
// After a failed refresh the provider is left alone for this long, so a
// CoinGecko outage costs one slow request instead of one per user request.
const FAILURE_COOLDOWN_MS = 15_000;
const DEFAULT_MAX_STALE_MS = 600_000;
// Decimal places a payout is rounded down to, per asset.
const PAYOUT_PRECISION = {
  TON: 4,
  USDT: 2,
};
const COINGECKO_IDS = {
  TON: 'the-open-network',
  USDT: 'tether',
  TRX: 'tron',
};

class PricingService {
  constructor() {
    this.cache = null;
    this.transport = null;
    this.pendingRefresh = null;
    this.lastFailureAt = 0;
  }

  // Stars are priced from config alone and never depend on market rates.
  getStarsQuote(balanceAmount) {
    const normalizedBalanceAmount = normalizeBalanceAmount(balanceAmount);
    const usdAmount = getUsdAmount(normalizedBalanceAmount);

    return {
      balanceAmount: normalizedBalanceAmount,
      usdAmount,
      amount: getStarsAmount(normalizedBalanceAmount, usdAmount),
      currency: 'XTR',
    };
  }

  // Always returns the Stars price. `methods.wallet` and `methods.cryptobot`
  // are null while no usable market rates are available.
  async getQuote(balanceAmount) {
    const stars = this.getStarsQuote(balanceAmount);
    const marketRates = await this.getMarketRatesOrNull();
    const { usdAmount } = stars;
    // Crypto Bot invoices carry Crypto Pay's fee on top (Config cryptoBot.payerFeePercent).
    const feePercent = Number(require('../Config').data.cryptoBot?.payerFeePercent || 0);
    const cryptoBotUsd = usdAmount / (1 - feePercent / 100);

    return {
      balanceAmount: stars.balanceAmount,
      usdAmount,
      updatedAt: marketRates ? marketRates.updatedAt : null,
      ratesAvailable: Boolean(marketRates),
      // The share of the Crypto Bot amounts that is Crypto Pay's fee.
      cryptobotFeePercent: feePercent,
      methods: {
        stars: {
          amount: stars.amount,
          currency: stars.currency,
        },
        wallet: marketRates
          ? {
            amount: divideUsdByRate(usdAmount, marketRates.assets.TON.usd, 4),
            currency: 'TON',
          }
          : null,
        cryptobot: marketRates
          ? {
            TON: {
              amount: divideUsdByRate(cryptoBotUsd, marketRates.assets.TON.usd, 4),
              currency: 'TON',
            },
            USDT: {
              amount: divideUsdByRate(cryptoBotUsd, marketRates.assets.USDT.usd, 2),
              currency: 'USDT',
            },
            TRX: {
              amount: divideUsdByRate(cryptoBotUsd, marketRates.assets.TRX.usd, 4),
              currency: 'TRX',
            },
          }
          : null,
      }
    };
  }

  // Same as getQuote, but fails with 503 when crypto prices are unavailable.
  async getCryptoQuote(balanceAmount) {
    const quote = await this.getQuote(balanceAmount);

    if (!quote.methods.wallet || !quote.methods.cryptobot) {
      throw AppError.serviceUnavailable('Exchange rates are temporarily unavailable. Please try again later.');
    }

    return quote;
  }

  // Price of a withdrawal in TON, taken when a moderator approves it.
  // Unlike deposit quotes this rounds DOWN and refuses stale rates: the
  // platform is the one paying, so it must never pay out at an old price.
  async getPayoutQuote(balanceAmount, asset = 'TON') {
    const amount = Number(balanceAmount);
    const payoutAsset = String(asset || 'TON').toUpperCase();

    if (!PAYOUT_PRECISION[payoutAsset]) {
      throw AppError.badRequest('Unsupported payout asset');
    }

    if (!Number.isFinite(amount) || amount <= 0) {
      throw AppError.badRequest('Withdrawal amount must be greater than zero');
    }

    let marketRates;

    try {
      marketRates = await this.getMarketRates({ allowStale: false });
    } catch (_error) {
      throw AppError.serviceUnavailable('Exchange rates are temporarily unavailable. Please try again later.');
    }

    const usdAmount = getUsdAmount(amount);
    const rateUsd = marketRates.assets[payoutAsset].usd;
    const payoutAmount = floorToPrecision(usdAmount / rateUsd, PAYOUT_PRECISION[payoutAsset]);

    if (payoutAmount <= 0) {
      throw AppError.conflict(`Withdrawal amount is too small to pay out in ${payoutAsset}`);
    }

    return {
      balanceAmount: amount,
      usdAmount,
      amount: payoutAmount,
      currency: payoutAsset,
      rateUsd,
      ratesUpdatedAt: marketRates.updatedAt,
    };
  }

  // Non-binding preview of a payout for the withdrawal form. Uses whatever
  // rates are available (possibly a few minutes old) and returns null amounts
  // when there are none; the real amount is fixed by getPayoutQuote.
  async getPayoutEstimate(balanceAmount) {
    const amount = Number(balanceAmount);
    const marketRates = await this.getMarketRatesOrNull();

    if (!marketRates || !Number.isFinite(amount) || amount <= 0) {
      return { TON: null, USDT: null };
    }

    const usdAmount = getUsdAmount(amount);
    const estimate = {};

    for (const asset of Object.keys(PAYOUT_PRECISION)) {
      estimate[asset] = floorToPrecision(usdAmount / marketRates.assets[asset].usd, PAYOUT_PRECISION[asset]);
    }

    return estimate;
  }

  // What a gift costing `starCount` Stars is charged at, in balance units.
  // Mirrors the deposit direction (balance -> Stars) and rounds up, so a gift
  // never costs the player less than the Stars the platform spends on it.
  getBalancePriceForStars(starCount) {
    const stars = Number(starCount);

    if (!Number.isFinite(stars) || stars <= 0) {
      throw AppError.badRequest('Gift price is invalid');
    }

    const starsUsdRate = Number(Config.starsUsdRate);
    const balanceUnitUsdRate = Number(Config.balanceUnitUsdRate || 1);
    const units = Number.isFinite(starsUsdRate) && starsUsdRate > 0
      ? (stars * starsUsdRate) / balanceUnitUsdRate
      : stars / Number(Config.starsPerBalanceUnit || 1);

    return Math.ceil(units * 100 - 1e-9) / 100;
  }

  async getMarketRatesOrNull() {
    try {
      return await this.getMarketRates();
    } catch (_error) {
      return null;
    }
  }

  // options.allowStale === false: only rates fetched within CACHE_TTL_MS are
  // acceptable; a failed refresh throws instead of falling back to older ones.
  async getMarketRates(options = {}) {
    const allowStale = options.allowStale !== false;
    const now = Date.now();

    if (this.cache && (now - this.cache.fetchedAt) < CACHE_TTL_MS) {
      return this.cache.value;
    }

    if (allowStale && (now - this.lastFailureAt) < FAILURE_COOLDOWN_MS) {
      return this.getStaleRatesOrThrow(new Error('Market rates provider is cooling down after a failure'));
    }

    try {
      return await this.refreshMarketRates();
    } catch (error) {
      if (!allowStale) {
        throw error;
      }

      return this.getStaleRatesOrThrow(error);
    }
  }

  // Concurrent callers share one in-flight request instead of each hitting
  // the provider when the cache expires.
  refreshMarketRates() {
    if (!this.pendingRefresh) {
      this.pendingRefresh = this.fetchMarketRates()
        .then((value) => {
          this.cache = {
            fetchedAt: Date.now(),
            value
          };
          this.lastFailureAt = 0;
          return value;
        })
        .catch((error) => {
          this.lastFailureAt = Date.now();
          Audit.log('pricing.rates.refresh_failed', null, {
            error: error.message || String(error),
            hasStaleRates: Boolean(this.cache)
          });
          throw error;
        })
        .finally(() => {
          this.pendingRefresh = null;
        });
    }

    return this.pendingRefresh;
  }

  getStaleRatesOrThrow(error) {
    const maxStaleMs = getMaxStaleMs();

    if (this.cache && (Date.now() - this.cache.fetchedAt) < maxStaleMs) {
      return this.cache.value;
    }

    throw error;
  }

  async fetchMarketRates() {
    const ids = Object.values(COINGECKO_IDS).join(',');
    const response = await this.getTransport().get('/simple/price', {
      params: {
        ids,
        vs_currencies: 'usd',
      }
    });

    const body = response.data || {};

    return {
      updatedAt: new Date().toISOString(),
      assets: {
        TON: { usd: extractUsdPrice(body[COINGECKO_IDS.TON]?.usd, 'TON') },
        USDT: { usd: extractUsdPrice(body[COINGECKO_IDS.USDT]?.usd, 'USDT') },
        TRX: { usd: extractUsdPrice(body[COINGECKO_IDS.TRX]?.usd, 'TRX') },
      }
    };
  }

  getTransport() {
    if (!this.transport) {
      this.transport = axios.create({
        baseURL: Config.coingeckoApiBaseUrl,
        timeout: REQUEST_TIMEOUT_MS,
        headers: Config.coingeckoApiKey
          ? { 'x-cg-demo-api-key': Config.coingeckoApiKey }
          : undefined,
      });
    }

    return this.transport;
  }
}

function normalizeBalanceAmount(value) {
  const amount = Number(value);

  if (!Number.isFinite(amount) || amount <= 0) {
    throw AppError.badRequest('Balance amount must be greater than zero');
  }

  // In cents (8.25 tops up exactly what a gift costs); at least 1.
  return Math.max(1, Math.round(amount * 100) / 100);
}

function getUsdAmount(balanceAmount) {
  return Money.roundAmount(balanceAmount * Number(Config.balanceUnitUsdRate || 1));
}

function getMaxStaleMs() {
  const seconds = Number(Config.maxStaleSeconds);

  return Number.isFinite(seconds) && seconds >= 0 ? seconds * 1000 : DEFAULT_MAX_STALE_MS;
}

function extractUsdPrice(value, asset) {
  const price = Number(value);

  if (!Number.isFinite(price) || price <= 0) {
    throw new Error(`Failed to load ${asset} market price`);
  }

  return price;
}

function divideUsdByRate(usdAmount, usdRate, precision = 2) {
  const multiplier = 10 ** precision;
  return Math.ceil((usdAmount / usdRate) * multiplier) / multiplier;
}

function floorToPrecision(value, precision) {
  const multiplier = 10 ** precision;
  // The epsilon keeps exact values (for example 12.5 stored as 12.4999...)
  // from losing a whole step to floating point noise.
  return Math.floor(value * multiplier + 1e-9) / multiplier;
}

function getStarsAmount(balanceAmount, usdAmount) {
  const starsUsdRate = Number(Config.starsUsdRate);

  if (Number.isFinite(starsUsdRate) && starsUsdRate > 0) {
    return Math.max(1, Math.ceil(usdAmount / starsUsdRate));
  }

  return Math.max(1, Math.round(balanceAmount * Number(Config.starsPerBalanceUnit || 1)));
}

module.exports = new PricingService();
