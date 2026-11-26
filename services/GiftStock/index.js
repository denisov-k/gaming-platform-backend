const { Op } = require('sequelize');

const Storage = require('../Storage');
const Audit = require('../Audit');
const AppError = require('../HttpError');
const TelegramPayments = require('../TelegramPayments');
const GiftPrices = require('../GiftPrices');

const StockGift = Storage.db.stockGift;
const AppState = Storage.db.appState;

const CONNECTION_STATE_KEY = 'telegram.business_connection';
const SYNC_TTL_MS = 5 * 60_000;
const MARKET_PRICES_TTL_MS = 10 * 60_000;
// A market price older than this is not used to sell a gift.
const MARKET_PRICE_MAX_AGE_MS = 60 * 60_000;
const PAGE_SIZE = 100;
const MAX_PAGES = 20;
const STOCK_ID_PREFIX = 'stock-';

const STATUS_AVAILABLE = 'available';
const STATUS_RESERVED = 'reserved';
const STATUS_SENT = 'sent';
const STATUS_GONE = 'gone';

// Collectible gifts kept on a Telegram Business account that the bot is
// connected to. The bot reads that account's gifts and transfers them to
// players as withdrawals. Prices are set by an admin: Telegram does not
// report a market price for a gift.
class GiftStockService {
  constructor() {
    this.lastSyncAt = 0;
    this.pendingSync = null;
    this.lastPricesAt = 0;
    this.pendingPrices = null;
    this.images = new Map();
  }

  // ---------------------------------------------------------------- prices

  // The price a player pays: the admin's manual price if set, otherwise the
  // market price while it is fresh. Null: the gift is not offered.
  effectivePrice(row) {
    if (row.price > 0) {
      return row.price;
    }

    const isFresh = row.market_price_at
      && (Date.now() - new Date(row.market_price_at).getTime()) < MARKET_PRICE_MAX_AGE_MS;

    return row.market_price > 0 && isFresh ? row.market_price : null;
  }

  // Recomputes market prices of the gifts on offer from the price aggregator.
  refreshMarketPrices() {
    if (!this.pendingPrices) {
      this.pendingPrices = this.runPriceRefresh().finally(() => {
        this.pendingPrices = null;
      });
    }

    return this.pendingPrices;
  }

  async refreshMarketPricesIfStale() {
    if (!GiftPrices.isConfigured() || (Date.now() - this.lastPricesAt) < MARKET_PRICES_TTL_MS) {
      return;
    }

    try {
      await this.refreshMarketPrices();
    } catch (error) {
      // Gifts keep their last price until it ages out (MARKET_PRICE_MAX_AGE_MS).
      this.lastPricesAt = Date.now();
      GiftPrices.logFailure(error);
    }
  }

  async runPriceRefresh() {
    if (!GiftPrices.isConfigured()) {
      throw AppError.conflict('Gift market prices are not configured (GIFTASSET_API_KEY)');
    }

    const rows = await StockGift.findAll({
      where: {
        status: {
          [Op.in]: [STATUS_AVAILABLE, STATUS_RESERVED]
        }
      }
    });
    let priced = 0;
    let missing = 0;

    for (const row of rows) {
      const quote = await GiftPrices.getBalancePrice(row.base_name, row.details?.model);

      if (!quote) {
        missing += 1;
        await row.update({ market_price: null, market_price_ton: null, market_price_basis: null, market_price_at: null });
        continue;
      }

      priced += 1;
      await row.update({
        market_price: quote.price.toFixed(2),
        market_price_ton: quote.ton.toFixed(4),
        market_price_basis: quote.basis,
        market_price_at: new Date(),
      });
    }

    this.lastPricesAt = Date.now();

    const summary = { priced, missing };
    Audit.log('gift_stock.prices.refreshed', null, summary);

    return summary;
  }

  // ---------------------------------------------------------------- connection

  // Called for every `business_connection` update: the account owner connected
  // the bot, changed its rights, or disconnected it.
  async handleBusinessConnection(connection) {
    if (!connection?.id) {
      return;
    }

    await AppState.upsert({
      key: CONNECTION_STATE_KEY,
      value: {
        id: String(connection.id),
        is_enabled: Boolean(connection.is_enabled),
        user_id: connection.user?.id || null,
        username: connection.user?.username || null,
        rights: connection.rights || {},
        updated_at: new Date().toISOString(),
      }
    });

    this.lastSyncAt = 0;

    Audit.log('gift_stock.connection.updated', null, {
      connectionId: String(connection.id),
      enabled: Boolean(connection.is_enabled),
      userId: connection.user?.id || null,
    });
  }

  async getConnection() {
    // An explicit id in the environment wins over what the bot was told.
    if (process.env.TELEGRAM_BUSINESS_CONNECTION_ID) {
      return {
        id: process.env.TELEGRAM_BUSINESS_CONNECTION_ID,
        is_enabled: true,
        rights: null,
        source: 'env',
      };
    }

    const row = await AppState.findOne({
      where: {
        key: CONNECTION_STATE_KEY
      }
    });

    return row?.value?.id ? { ...row.value, source: 'telegram' } : null;
  }

  async getActiveConnectionId() {
    const connection = await this.getConnection();
    return connection && connection.is_enabled ? connection.id : null;
  }

  // ---------------------------------------------------------------- sync

  // Brings the table in line with the business account. Safe to call often:
  // concurrent callers share one run.
  sync() {
    if (!this.pendingSync) {
      this.pendingSync = this.runSync().finally(() => {
        this.pendingSync = null;
      });
    }

    return this.pendingSync;
  }

  async syncIfStale() {
    if ((Date.now() - this.lastSyncAt) < SYNC_TTL_MS) {
      return;
    }

    // No business account connected: nothing to sync, and no need to ask
    // again until the connection changes or the TTL passes.
    if (!(await this.getActiveConnectionId())) {
      this.lastSyncAt = Date.now();
      return;
    }

    try {
      await this.sync();
    } catch (error) {
      // Players still see the last known stock; the admin sync shows the error.
      Audit.log('gift_stock.sync.failed', null, { error: error.message || String(error) });
    }
  }

  async runSync() {
    const connectionId = await this.getActiveConnectionId();

    if (!connectionId) {
      throw AppError.conflict('The bot is not connected to a Telegram Business account');
    }

    const ownedGifts = await this.fetchOwnedUniqueGifts(connectionId);
    const seenIds = [];
    let added = 0;

    for (const owned of ownedGifts) {
      const ownedGiftId = String(owned.owned_gift_id);
      const gift = owned.gift || {};
      const values = {
        name: String(gift.name || ownedGiftId),
        base_name: String(gift.base_name || gift.name || 'Gift'),
        number: Number.isInteger(gift.number) ? gift.number : null,
        details: {
          model: gift.model?.name || null,
          symbol: gift.symbol?.name || null,
          backdrop: gift.backdrop?.name || null,
          backdrop_colors: gift.backdrop?.colors || null,
          emoji: gift.model?.sticker?.emoji || null,
        },
        thumbnail_file_id: gift.model?.sticker?.thumbnail?.file_id || null,
        can_be_transferred: Boolean(owned.can_be_transferred),
        transfer_star_count: Number.isInteger(owned.transfer_star_count) ? owned.transfer_star_count : null,
        next_transfer_at: owned.next_transfer_date ? new Date(owned.next_transfer_date * 1000) : null,
      };

      seenIds.push(ownedGiftId);

      const existing = await StockGift.findOne({
        where: {
          owned_gift_id: ownedGiftId
        }
      });

      if (!existing) {
        await StockGift.create({ owned_gift_id: ownedGiftId, ...values });
        added += 1;
        continue;
      }

      // A gift that came back to the account is offered again; reserved and
      // sent rows keep their status.
      await existing.update({
        ...values,
        status: existing.status === STATUS_GONE ? STATUS_AVAILABLE : existing.status,
      });
    }

    // Left the account some other way (sold or transferred by hand).
    const [gone] = await StockGift.update(
      { status: STATUS_GONE },
      {
        where: {
          status: STATUS_AVAILABLE,
          owned_gift_id: {
            [Op.notIn]: seenIds.length > 0 ? seenIds : ['']
          }
        }
      }
    );

    this.lastSyncAt = Date.now();
    this.images.clear();

    const summary = { onAccount: ownedGifts.length, added, gone };
    Audit.log('gift_stock.sync.completed', null, summary);

    // New gifts get a market price right away.
    if (added > 0 && GiftPrices.isConfigured()) {
      this.lastPricesAt = 0;
      await this.refreshMarketPricesIfStale();
    }

    return summary;
  }

  async fetchOwnedUniqueGifts(connectionId) {
    const gifts = [];
    let offset = '';

    for (let page = 0; page < MAX_PAGES; page += 1) {
      const result = await TelegramPayments.callBotApi('getBusinessAccountGifts', {
        business_connection_id: connectionId,
        // Only collectibles that can still be moved inside Telegram.
        exclude_unlimited: true,
        exclude_limited_upgradable: true,
        exclude_limited_non_upgradable: true,
        exclude_from_blockchain: true,
        limit: PAGE_SIZE,
        offset,
      });

      for (const owned of result?.gifts || []) {
        if (owned?.type === 'unique' && owned.owned_gift_id && !owned.gift?.is_burned) {
          gifts.push(owned);
        }
      }

      offset = result?.next_offset || '';

      if (!offset) {
        break;
      }
    }

    return gifts;
  }

  // ---------------------------------------------------------------- catalogue

  // What players can pick right now: priced, on the account, transferable.
  async listForPlayers() {
    await this.syncIfStale();
    await this.refreshMarketPricesIfStale();

    const rows = await StockGift.findAll({
      where: {
        status: STATUS_AVAILABLE,
        can_be_transferred: true,
        [Op.or]: [
          { next_transfer_at: null },
          { next_transfer_at: { [Op.lte]: new Date() } }
        ]
      },
      order: [['id', 'ASC']]
    });

    return rows
      .map((row) => ({ row, price: this.effectivePrice(row) }))
      .filter((entry) => entry.price > 0)
      .sort((a, b) => a.price - b.price || a.row.id - b.row.id)
      .map(({ row, price }) => ({
        id: `${STOCK_ID_PREFIX}${row.id}`,
        name: formatGiftTitle(row),
        model: row.details?.model || null,
        emoji: row.details?.emoji || '\u{1F381}',
        image: row.thumbnail_file_id ? `media/gifts/${STOCK_ID_PREFIX}${row.id}` : null,
        price,
      }));
  }

  async listForAdmin() {
    const rows = await StockGift.findAll({
      order: [['status', 'ASC'], ['id', 'ASC']]
    });

    return rows.map((row) => ({
      id: row.id,
      owned_gift_id: row.owned_gift_id,
      name: row.name,
      title: formatGiftTitle(row),
      link: `https://t.me/nft/${row.name}`,
      details: row.details,
      // price: manual override; market_*: from the aggregator; effective_price:
      // what a player pays now (null: not offered).
      price: row.price,
      market_price: row.market_price,
      market_price_ton: row.market_price_ton,
      market_price_basis: row.market_price_basis,
      market_price_at: row.market_price_at,
      effective_price: this.effectivePrice(row),
      status: row.status,
      reserved_transaction_id: row.reserved_transaction_id,
      can_be_transferred: row.can_be_transferred,
      transfer_star_count: row.transfer_star_count,
      next_transfer_at: row.next_transfer_at,
    }));
  }

  async setPrice(stockGiftId, price) {
    const row = await StockGift.findOne({
      where: {
        id: stockGiftId
      }
    });

    if (!row) {
      throw AppError.notFound('Stock gift not found');
    }

    await row.update({
      price: price === null || price === undefined ? null : Number(price).toFixed(2),
    });

    return row;
  }

  isStockGiftId(giftId) {
    return String(giftId || '').startsWith(STOCK_ID_PREFIX);
  }

  parseStockGiftId(giftId) {
    const id = Number(String(giftId).slice(STOCK_ID_PREFIX.length));

    if (!Number.isInteger(id) || id <= 0) {
      throw AppError.badRequest('Gift ID is invalid');
    }

    return id;
  }

  // ---------------------------------------------------------------- withdrawal

  // Locks the gift row inside the caller's database transaction and returns
  // it if a player can still take it. The caller reserves it with
  // markReserved once the withdrawal request row exists.
  async lockAvailable(stockGiftId, t) {
    const row = await StockGift.findOne({
      where: {
        id: stockGiftId
      },
      transaction: t,
      lock: t.LOCK.UPDATE
    });

    const isOffered = row
      && row.status === STATUS_AVAILABLE
      && row.can_be_transferred
      && this.effectivePrice(row) > 0
      && (!row.next_transfer_at || row.next_transfer_at <= new Date());

    if (!isOffered) {
      throw AppError.conflict('This gift is no longer available');
    }

    return row;
  }

  async markReserved(row, transactionId, t) {
    await row.update({
      status: STATUS_RESERVED,
      reserved_transaction_id: transactionId,
    }, { transaction: t });
  }

  // Puts a reserved gift back on offer (the withdrawal was rejected).
  async release(stockGiftId, t) {
    await StockGift.update(
      { status: STATUS_AVAILABLE, reserved_transaction_id: null },
      {
        where: {
          id: stockGiftId,
          status: STATUS_RESERVED
        },
        transaction: t
      }
    );
  }

  // Transfers a reserved gift to the player's Telegram account.
  async transferReserved(stockGiftId, transactionId, telegramUserId) {
    const row = await StockGift.findOne({
      where: {
        id: stockGiftId
      }
    });

    if (!row || row.status !== STATUS_RESERVED || row.reserved_transaction_id !== transactionId) {
      throw AppError.conflict('The gift is not reserved for this withdrawal request');
    }

    const connectionId = await this.getActiveConnectionId();

    if (!connectionId) {
      throw AppError.conflict('The bot is not connected to a Telegram Business account');
    }

    const payload = {
      business_connection_id: connectionId,
      owned_gift_id: row.owned_gift_id,
      new_owner_chat_id: Number(telegramUserId),
    };

    // A paid transfer is charged to the business account's Stars balance.
    if (row.transfer_star_count > 0) {
      payload.star_count = row.transfer_star_count;
    }

    try {
      await TelegramPayments.callBotApi('transferGift', payload);
    } catch (error) {
      // Typical causes: the player's chat was not active in the last 24
      // hours, not enough Stars on the business account, or missing rights.
      Audit.log('gift_stock.transfer.failed', null, {
        stockGiftId: row.id,
        transactionId,
        telegramUserId: Number(telegramUserId),
        error: error.message || String(error),
      });

      throw AppError.conflict(`Telegram refused to transfer the gift: ${error.message}`);
    }

    await row.update({ status: STATUS_SENT });

    Audit.log('gift_stock.transfer.completed', null, {
      stockGiftId: row.id,
      transactionId,
      telegramUserId: Number(telegramUserId),
    });

    return row;
  }

  // ---------------------------------------------------------------- pictures

  async getImage(giftId) {
    const id = this.parseStockGiftId(giftId);

    if (this.images.has(id)) {
      return this.images.get(id);
    }

    const row = await StockGift.findOne({
      where: {
        id
      }
    });

    if (!row?.thumbnail_file_id) {
      return null;
    }

    const file = await TelegramPayments.callBotApi('getFile', { file_id: row.thumbnail_file_id });
    const image = await TelegramPayments.downloadFile(file.file_path);

    this.images.set(id, image);

    return image;
  }
}

function formatGiftTitle(row) {
  return row.number ? `${row.base_name} #${row.number}` : row.base_name;
}

module.exports = new GiftStockService();
