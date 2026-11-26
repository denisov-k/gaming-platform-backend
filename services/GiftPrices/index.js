const axios = require('axios');

const Config = require('../Config').data;
const Audit = require('../Audit');
const Money = require('../Money');
const Pricing = require('../Pricing');

const CACHE_TTL_MS = 10 * 60_000;
const REQUEST_TIMEOUT_MS = 20_000;
const MARKETPLACES = ['portals', 'tonnel', 'mrkt', 'getgems'];

// Market prices of collectible Telegram gifts from GiftAsset
// (https://giftasset.gifts), an aggregator of the Portals, Tonnel, MRKT and
// GetGems marketplaces. Floors are in TON.
//
// The price of a gift is the lowest current listing ("floor") across those
// marketplaces: for its model when known, otherwise for its collection. It is
// converted to balance units at the current TON rate, plus a markup that
// covers marketplace fees and price moves.
class GiftPricesService {
  constructor() {
    this.cache = null;
    this.pending = null;
    this.transport = null;
  }

  isConfigured() {
    return Boolean(getConfig().apiKey);
  }

  // { collections: Map<key, { floor, models: Map<key, floor> }>, fetchedAt }
  async getPriceList() {
    if (this.cache && (Date.now() - this.cache.fetchedAt) < CACHE_TTL_MS) {
      return this.cache;
    }

    if (!this.pending) {
      this.pending = this.fetchPriceList()
        .then((raw) => {
          this.cache = { ...parsePriceList(raw), fetchedAt: Date.now() };
          return this.cache;
        })
        .finally(() => {
          this.pending = null;
        });
    }

    return this.pending;
  }

  async fetchPriceList() {
    const response = await this.getTransport().get('/api/v1/gifts/get_gifts_price_list', {
      params: { models: true, premarket: false }
    });

    return response.data;
  }

  // Floor in TON for a gift, or null when the market has no fresh price.
  async getFloorTon(collectionName, modelName) {
    const priceList = await this.getPriceList();
    const collection = priceList.collections.get(normalizeName(collectionName));

    if (!collection) {
      return null;
    }

    const modelFloor = modelName ? collection.models.get(normalizeName(modelName)) : null;

    if (modelFloor) {
      return { ton: modelFloor, basis: 'model' };
    }

    return collection.floor ? { ton: collection.floor, basis: 'collection' } : null;
  }

  // Price in balance units for selling the gift to a player, or null.
  async getBalancePrice(collectionName, modelName) {
    const floor = await this.getFloorTon(collectionName, modelName);

    if (!floor) {
      return null;
    }

    const rates = await Pricing.getMarketRatesOrNull();

    if (!rates) {
      return null;
    }

    const config = getConfig();
    const usd = floor.ton * rates.assets.TON.usd;
    const balanceUnits = usd / Number(Config.pricing.balanceUnitUsdRate || 1);
    const withMarkup = balanceUnits * (1 + config.markupPercent / 100);

    return {
      price: Math.ceil(Money.roundAmount(withMarkup * 100) - 1e-9) / 100,
      ton: floor.ton,
      basis: floor.basis,
      tonUsd: rates.assets.TON.usd,
    };
  }

  getTransport() {
    if (!this.transport) {
      const config = getConfig();

      this.transport = axios.create({
        baseURL: config.baseUrl,
        timeout: REQUEST_TIMEOUT_MS,
        headers: { 'X-API-Key': config.apiKey },
      });
    }

    return this.transport;
  }

  logFailure(error) {
    Audit.log('gift_prices.fetch_failed', null, {
      status: error.response?.status || null,
      error: error.message || String(error),
    });
  }
}

function getConfig() {
  const config = Config.giftPrices || {};
  const markup = Number(config.markupPercent);

  return {
    apiKey: String(config.apiKey || ''),
    baseUrl: config.baseUrl || 'https://giftasset.gifts',
    markupPercent: Number.isFinite(markup) && markup >= 0 ? markup : 10,
  };
}

// Collection names are matched loosely: "Durov’s Cap", "Durov's Cap" and
// "DurovsCap" are the same collection.
function normalizeName(value) {
  return String(value || '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

// Lowest positive price across the marketplaces in an entry like
// { portals: 95.99, tonnel: 97, mrkt: null, getgems: { price: 101 } }.
function lowestFloor(entry) {
  if (typeof entry === 'number') {
    return entry > 0 ? entry : null;
  }

  if (!entry || typeof entry !== 'object') {
    return null;
  }

  const prices = MARKETPLACES
    .map((market) => toPrice(entry[market]))
    .filter((price) => price !== null);

  return prices.length > 0 ? Math.min(...prices) : null;
}

function toPrice(value) {
  const raw = value && typeof value === 'object'
    ? value.floor ?? value.price ?? value.floor_ton ?? null
    : value;
  const price = Number(raw);

  return Number.isFinite(price) && price > 0 ? price : null;
}

// The documented shape is
//   { collection_floors: { "<Collection>": { portals, tonnel, mrkt, getgems, ... } },
//     models_prices: { "<Collection>": { models: { "<Model>": { portals, ... } } } } }
// Model prices are also accepted nested under the collection entry, since the
// exact placement in this endpoint is not documented.
function parsePriceList(raw) {
  const collections = new Map();
  const floors = raw?.collection_floors || {};
  const modelsPrices = raw?.models_prices || {};

  const ensure = (name) => {
    const key = normalizeName(name);

    if (!collections.has(key)) {
      collections.set(key, { floor: null, models: new Map() });
    }

    return collections.get(key);
  };

  for (const [name, entry] of Object.entries(floors)) {
    const collection = ensure(name);
    collection.floor = lowestFloor(entry);

    for (const [model, modelEntry] of Object.entries(entry?.models || {})) {
      const floor = lowestFloor(modelEntry);

      if (floor) {
        collection.models.set(normalizeName(model), floor);
      }
    }
  }

  for (const [name, entry] of Object.entries(modelsPrices)) {
    const collection = ensure(name);

    for (const [model, modelEntry] of Object.entries(entry?.models || entry || {})) {
      const floor = lowestFloor(modelEntry);

      if (floor) {
        collection.models.set(normalizeName(model), floor);
      }
    }
  }

  return { collections };
}

module.exports = new GiftPricesService();
module.exports.parsePriceList = parsePriceList;
module.exports.normalizeName = normalizeName;
