const axios = require('axios');

const Config = require('../Config').data.pricing;
const AppError = require('../HttpError');
const Money = require('../Money');

const CACHE_TTL_MS = 60_000;
const COINGECKO_IDS = {
  TON: 'the-open-network',
  USDT: 'tether',
  TRX: 'tron',
};

class PricingService {
  constructor() {
    this.cache = null;
    this.transport = null;
  }

  async getQuote(balanceAmount) {
    const normalizedBalanceAmount = normalizeBalanceAmount(balanceAmount);
    const marketRates = await this.getMarketRates();
    const usdAmount = Money.roundAmount(normalizedBalanceAmount * Number(Config.balanceUnitUsdRate || 1));

    return {
      balanceAmount: normalizedBalanceAmount,
      usdAmount,
      updatedAt: marketRates.updatedAt,
      methods: {
        stars: {
          amount: getStarsAmount(normalizedBalanceAmount, usdAmount),
          currency: 'XTR',
        },
        wallet: {
          amount: divideUsdByRate(usdAmount, marketRates.assets.TON.usd, 4),
          currency: 'TON',
        },
        cryptobot: {
          TON: {
            amount: divideUsdByRate(usdAmount, marketRates.assets.TON.usd, 4),
            currency: 'TON',
          },
          USDT: {
            amount: divideUsdByRate(usdAmount, marketRates.assets.USDT.usd, 2),
            currency: 'USDT',
          },
          TRX: {
            amount: divideUsdByRate(usdAmount, marketRates.assets.TRX.usd, 4),
            currency: 'TRX',
          },
        }
      }
    };
  }

  async getMarketRates() {
    if (this.cache && (Date.now() - this.cache.fetchedAt) < CACHE_TTL_MS) {
      return this.cache.value;
    }

    const ids = Object.values(COINGECKO_IDS).join(',');
    const response = await this.getTransport().get('/simple/price', {
      params: {
        ids,
        vs_currencies: 'usd',
      }
    });

    const body = response.data || {};
    const value = {
      updatedAt: new Date().toISOString(),
      assets: {
        TON: { usd: extractUsdPrice(body[COINGECKO_IDS.TON]?.usd, 'TON') },
        USDT: { usd: extractUsdPrice(body[COINGECKO_IDS.USDT]?.usd, 'USDT') },
        TRX: { usd: extractUsdPrice(body[COINGECKO_IDS.TRX]?.usd, 'TRX') },
      }
    };

    this.cache = {
      fetchedAt: Date.now(),
      value
    };

    return value;
  }

  getTransport() {
    if (!this.transport) {
      this.transport = axios.create({
        baseURL: Config.coingeckoApiBaseUrl,
        timeout: 30_000,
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

  return Math.round(amount);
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

function getStarsAmount(balanceAmount, usdAmount) {
  const starsUsdRate = Number(Config.starsUsdRate);

  if (Number.isFinite(starsUsdRate) && starsUsdRate > 0) {
    return Math.max(1, Math.ceil(usdAmount / starsUsdRate));
  }

  return Math.max(1, Math.round(balanceAmount * Number(Config.starsPerBalanceUnit || 1)));
}

module.exports = new PricingService();
