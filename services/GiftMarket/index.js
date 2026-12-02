// Gift deposits and withdrawals through Telegram's gift market.
//
// Deposit: a player sends a collectible gift to the market account (a user
// account, see ./client.js). If the collection is accepted, the sender's
// balance is credited with the cheapest current listing of the collection,
// at the rate the platform gets for Stars, minus a discount. The gift stays
// on the account.
//
// Withdrawal: the player picks an accepted collection and pays the cheapest
// listing at the rate the platform pays for Stars, plus a markup. On a
// moderator's approval the player gets a gift of that collection: one from
// deposits when there is one that can be passed on, otherwise one bought on
// the market straight onto the player's account. The purchase is refused if
// the market went up by more than the tolerance since the request.

const { Op } = require('sequelize');

const Storage = require('../Storage');
const Audit = require('../Audit');
const AppError = require('../HttpError');
const Config = require('../Config');

const MarketCollection = Storage.db.marketCollection;
const MarketGift = Storage.db.marketGift;
const AppState = Storage.db.appState;
const User = Storage.db.user;

const MARKET_ID_PREFIX = 'market-';
const DEPOSIT_REASON = 'deposit_gift';
// Floors are refreshed this often, and not used once older than the max age.
const FLOOR_TTL_MS = 10 * 60_000;
const FLOOR_MAX_AGE_MS = 30 * 60_000;
const LISTINGS_PER_LOOKUP = 5;
const SINCE_STATE_KEY = 'gift_market.since';

const STATUS_CREDITED = 'credited';
const STATUS_HELD = 'held';
const STATUS_RESERVED = 'reserved';
const STATUS_SENT = 'sent';
const STATUS_GONE = 'gone';

// Loaded on first use: the controller depends on services that depend on this.
function Transactions() {
  return require('../../controllers/Transactions');
}

function settings() {
  return Config.data.giftMarket;
}

function balanceUnitUsd() {
  return Number(Config.data.pricing.balanceUnitUsdRate || 1);
}

// A collection's models change rarely; model prices like collection floors.
const MODELS_TTL_MS = 30 * 60_000;
const MAX_PLAYER_GIFTS = 30;
const PICTURE_ID_PREFIX = 'model-';
const MAX_PICTURE_FILES = 5000;
const MAX_PICTURES = 500;
// Withdrawal offers: models among this many cheapest Stars listings, at most
// MAX_OFFER_MODELS of them per collection.
const OFFER_LISTINGS = 60;
const MAX_OFFER_MODELS = 12;
// How often the catalog and all prices are gone through.
const SWEEP_INTERVAL_MS = 30 * 60_000;
// The withdrawal list shows a collection's price "from" while the
// background pass keeps it this fresh.
const LISTED_PRICE_MAX_AGE_MS = 3 * SWEEP_INTERVAL_MS;
const COLLECTION_PICTURE_PREFIX = 'collection-';
const LISTING_PICTURE_PREFIX = 'listing-';

// Telegram's colour (0xRRGGBB integer) as CSS, or null.
function cssColor(value) {
  return Number.isInteger(value) && value >= 0 ? `#${value.toString(16).padStart(6, '0')}` : null;
}

class GiftMarketService {
  constructor() {
    this.client = require('./client');
    this.refreshTimer = null;
    // giftId -> { at, models }; "giftId:documentId" -> { at, stars }
    this.modelsCache = new Map();
    this.modelPriceCache = new Map();
    // Pictures of player gifts: only files the server itself listed can be
    // fetched through it (picture id -> Telegram file id), and the images.
    this.pictureFiles = new Map();
    this.pictures = new Map();
    // giftId -> { at, offers }
    this.offersCache = new Map();
    // Picture ids of listings offered for withdrawal ("listing-<slug>").
    this.listingPictures = new Set();
  }

  // ---------------------------------------------------------------- pictures

  // The picture id of a gift model's preview, served at media/gifts/<id>.
  registerPicture(thumbnail) {
    if (!thumbnail?.file_id || !thumbnail.file_unique_id) {
      return null;
    }

    const id = `${PICTURE_ID_PREFIX}${thumbnail.file_unique_id}`;

    if (!this.pictureFiles.has(id)) {
      if (this.pictureFiles.size >= MAX_PICTURE_FILES) {
        this.pictureFiles.delete(this.pictureFiles.keys().next().value);
      }
      this.pictureFiles.set(id, thumbnail.file_id);
    }

    return id;
  }

  isPictureId(value) {
    const id = String(value || '');
    return id.startsWith(PICTURE_ID_PREFIX)
      || id.startsWith(COLLECTION_PICTURE_PREFIX)
      || id.startsWith(LISTING_PICTURE_PREFIX);
  }

  // The picture id of a listing this server offered: its model, read
  // through the bot when first asked for.
  allowListingPicture(slug) {
    const id = `${LISTING_PICTURE_PREFIX}${slug}`;

    if (!this.listingPictures.has(id)) {
      if (this.listingPictures.size >= MAX_PICTURE_FILES) {
        this.listingPictures.delete(this.listingPictures.values().next().value);
      }
      this.listingPictures.add(id);
    }

    return id;
  }

  async listingPictureFile(id) {
    if (!this.listingPictures.has(id)) {
      return null;
    }

    const gift = await require('../TelegramPayments').callBotApi('getUniqueGift', { name: id.slice(LISTING_PICTURE_PREFIX.length) });
    return gift?.model?.sticker?.thumbnail?.file_id || null;
  }

  // A collection's picture: the model of a listing the background price pass
  // saved, read through the bot. No request to the market here: a screen of
  // collections would be a burst of them.
  async collectionPictureFile(giftId) {
    const collection = /^\d{1,32}$/.test(giftId)
      ? await MarketCollection.findOne({ where: { gift_id: giftId, withdraw_enabled: true } })
      : null;

    if (!collection?.picture_slug) {
      return null;
    }

    const gift = await require('../TelegramPayments').callBotApi('getUniqueGift', { name: collection.picture_slug });
    return gift?.model?.sticker?.thumbnail?.file_id || null;
  }

  // { buffer, contentType } of a picture this server listed, or null.
  async getPicture(id) {
    if (this.pictures.has(id)) {
      return this.pictures.get(id);
    }

    const fileId = id.startsWith(COLLECTION_PICTURE_PREFIX)
      ? await this.collectionPictureFile(id.slice(COLLECTION_PICTURE_PREFIX.length))
      : id.startsWith(LISTING_PICTURE_PREFIX)
        ? await this.listingPictureFile(id)
        : this.pictureFiles.get(id);

    if (!fileId) {
      return null;
    }

    const TelegramPayments = require('../TelegramPayments');
    const file = await TelegramPayments.callBotApi('getFile', { file_id: fileId });
    const image = await TelegramPayments.downloadFile(file.file_path);

    if (this.pictures.size >= MAX_PICTURES) {
      this.pictures.delete(this.pictures.keys().next().value);
    }
    this.pictures.set(id, image);

    return image;
  }

  // ---------------------------------------------------------------- gift prices

  async collectionModels(giftId) {
    const cached = this.modelsCache.get(String(giftId));

    if (cached && Date.now() - cached.at < MODELS_TTL_MS) {
      return cached.models;
    }

    const models = await this.client.collectionModels(giftId);
    this.modelsCache.set(String(giftId), { at: Date.now(), models });
    return models;
  }

  async modelFloor(giftId, documentId) {
    const key = `${giftId}:${documentId}`;
    const cached = this.modelPriceCache.get(key);

    if (cached && Date.now() - cached.at < FLOOR_TTL_MS) {
      return cached.stars;
    }

    const { listings } = await this.client.cheapestListings(giftId, LISTINGS_PER_LOOKUP, { modelDocumentId: documentId });
    const stars = listings.length ? Math.min(...listings.map((listing) => listing.stars)) : null;
    this.modelPriceCache.set(key, { at: Date.now(), stars });
    return stars;
  }

  // What one gift sells for: the cheapest listing of its model (the model
  // decides most of the price: a rare one costs many times the collection's
  // cheapest). { stars, listings, rare }: rare means too few listings of the
  // model to trust the price for an automatic credit. stars is null when the
  // market has no price for it.
  async giftPrice(giftId, modelName) {
    const models = await this.collectionModels(giftId);
    const model = modelName ? models.find((item) => item.name === modelName) : null;

    if (!model || !model.documentId) {
      return { stars: null, listings: 0, rare: true };
    }

    const stars = await this.modelFloor(giftId, model.documentId);
    return { stars: stars > 0 ? stars : null, listings: model.listings, rare: model.listings < settings().modelMinListings };
  }

  isEnabled() {
    return this.client.isConfigured();
  }

  // ---------------------------------------------------------------- startup

  // Connects the account, credits gifts that arrived while the server was
  // down, and keeps floors fresh.
  async start() {
    if (!this.isEnabled()) {
      return false;
    }

    await this.client.start((gift) => this.handleIncomingGift(gift));
    await this.reconcile();
    await this.syncCatalog().catch((error) => this.logFailure('catalog', error));
    this.sweepFloors();

    // New collections appear on the market now and then; prices move all
    // the time. Both are read slowly, not to load the account.
    this.refreshTimer = setInterval(() => {
      this.syncCatalog()
        .catch((error) => this.logFailure('catalog', error))
        .finally(() => this.sweepFloors());
    }, SWEEP_INTERVAL_MS);
    this.refreshTimer.unref();

    Audit.log('gift_market.started', null, { account: (await this.client.getMe())?.username || null });
    return true;
  }

  logFailure(what, error) {
    Audit.log(`gift_market.${what}.failed`, null, { error: error.message || String(error) });
  }

  // Only gifts received after the market was first started count as
  // deposits: whatever the account held before is not credited to anyone.
  async getSince() {
    const row = await AppState.findOne({ where: { key: SINCE_STATE_KEY } });

    if (row?.value?.at) {
      return new Date(row.value.at);
    }

    const at = new Date();
    await AppState.upsert({ key: SINCE_STATE_KEY, value: { at: at.toISOString() } });
    return at;
  }

  async reconcile() {
    const since = await this.getSince();
    const received = await this.client.listReceivedGifts();
    const onAccount = new Set(received.map((gift) => gift.msgId));

    for (const gift of received) {
      if (gift.receivedAt >= since) {
        await this.handleIncomingGift(gift);
      }
    }

    // Left the account some other way (passed on or sold by hand).
    const [gone] = await MarketGift.update(
      { status: STATUS_GONE },
      {
        where: {
          status: { [Op.in]: [STATUS_CREDITED, STATUS_HELD] },
          msg_id: { [Op.notIn]: onAccount.size ? [...onAccount] : [0] },
        }
      }
    );

    Audit.log('gift_market.reconciled', null, { onAccount: received.length, gone });
  }

  // ---------------------------------------------------------------- prices

  // With GIFT_MARKET_ALL_COLLECTIONS every collection on the market is
  // accepted and given out: missing ones are added, switched on. A
  // collection an admin switched off stays off.
  async syncCatalog() {
    if (!settings().allCollections) {
      return { added: 0 };
    }

    const catalog = await this.client.listCollections();
    const known = new Set((await MarketCollection.findAll({ attributes: ['gift_id'] })).map((row) => row.gift_id));
    let added = 0;

    for (const entry of catalog) {
      if (known.has(entry.giftId)) continue;

      await MarketCollection.findOrCreate({
        where: { gift_id: entry.giftId },
        defaults: { title: entry.title, deposit_enabled: true, withdraw_enabled: true, listings: entry.onResale },
      });
      added += 1;
    }

    if (added) Audit.log('gift_market.catalog.synced', null, { onMarket: catalog.length, added });
    return { added };
  }

  // Refreshes the prices of the open collections one at a time, with a pause
  // between them: the withdrawal list shows a price per collection, and a
  // hundred collections at once would look like flooding to Telegram. Only
  // one pass runs at a time.
  sweepFloors() {
    if (!this.sweeping) {
      this.sweeping = this.runSweep()
        .catch((error) => this.logFailure('sweep', error))
        .finally(() => {
          this.sweeping = null;
        });
    }

    return this.sweeping;
  }

  async runSweep() {
    const collections = await MarketCollection.findAll({
      where: { [Op.or]: [{ deposit_enabled: true }, { withdraw_enabled: true }] },
      // Never-read and oldest first.
      order: [[Storage.db.sequelize.literal('"floor_at" IS NULL'), 'DESC'], ['floor_at', 'ASC']],
    });

    for (const collection of collections) {
      const age = collection.floor_at ? Date.now() - new Date(collection.floor_at).getTime() : Infinity;

      if (age < FLOOR_TTL_MS && collection.picture_slug) continue;

      await this.refreshFloor(collection).catch((error) => this.logFailure('floor', error));
      await new Promise((resolve) => setTimeout(resolve, settings().sweepPauseMs));
    }
  }

  // Kept for the admin button: starts a pass, does not wait for it.
  async refreshFloors() {
    this.sweepFloors();
  }

  // Two prices per collection:
  //   floor_stars  the cheapest listing of all, in Stars (many sellers take
  //                TON only): what a gift sells for, used for deposits;
  //   buy_stars    the cheapest listing that can be paid in Stars: what the
  //                platform pays, used for withdrawals.
  async refreshFloor(collection) {
    const all = await this.client.cheapestListings(collection.gift_id, LISTINGS_PER_LOOKUP);
    const payable = await this.client.cheapestListings(collection.gift_id, LISTINGS_PER_LOOKUP, { starsOnly: true });
    const lowest = (listings) => (listings.length ? Math.min(...listings.map((listing) => listing.stars)) : null);

    await collection.update({
      floor_stars: lowest(all.listings),
      buy_stars: lowest(payable.listings),
      picture_slug: all.listings[0]?.slug || collection.picture_slug || null,
      listings: all.count,
      floor_at: new Date(),
    });
    return collection;
  }

  // A collection's prices, read again if they are getting old. Null fields:
  // no price.
  async freshPrices(collection) {
    const age = collection.floor_at ? Date.now() - new Date(collection.floor_at).getTime() : Infinity;

    if (age >= FLOOR_TTL_MS) {
      try {
        await this.refreshFloor(collection);
      } catch (error) {
        this.logFailure('floor', error);
        if (age >= FLOOR_MAX_AGE_MS) return { floorStars: null, buyStars: null };
      }
    }

    return {
      floorStars: collection.floor_stars > 0 ? collection.floor_stars : null,
      buyStars: collection.buy_stars > 0 ? collection.buy_stars : null,
    };
  }

  // What a gift of the collection sells for (deposits).
  async freshFloor(collection) {
    return (await this.freshPrices(collection)).floorStars;
  }

  // What the platform pays for one (withdrawals).
  async freshBuyPrice(collection) {
    return (await this.freshPrices(collection)).buyStars;
  }

  isWithinCap(collection, floorStars) {
    return !(collection.max_stars > 0) || floorStars <= collection.max_stars;
  }

  // What a deposit of a gift worth floorStars is credited with (rounded down).
  creditFor(floorStars) {
    const { starsSellUsd, depositDiscountPercent } = settings();
    const units = (floorStars * starsSellUsd * (1 - depositDiscountPercent / 100)) / balanceUnitUsd();
    return Math.floor(units * 100) / 100;
  }

  // What a withdrawal of a gift worth floorStars costs the player (rounded up).
  withdrawPriceFor(floorStars) {
    const { starsBuyUsd, withdrawMarkupPercent } = settings();
    const units = (floorStars * starsBuyUsd * (1 + withdrawMarkupPercent / 100)) / balanceUnitUsd();
    return Math.ceil(units * 100) / 100;
  }

  maxStarsFor(floorStars) {
    return Math.floor(floorStars * (1 + settings().priceTolerancePercent / 100));
  }

  // ---------------------------------------------------------------- deposits

  // Whether a gift of this collection and model is credited automatically,
  // and with what. holdReason null: credited with `credit`; otherwise it
  // waits for a moderator (stars may still be known, for display).
  async assessDeposit(collection, giftId, modelName) {
    if (!collection?.deposit_enabled) {
      return { holdReason: 'collection_not_accepted', stars: null, credit: null };
    }

    let price;
    try {
      price = await this.giftPrice(giftId, modelName);
    } catch (error) {
      this.logFailure('gift_price', error);
      return { holdReason: 'no_price', stars: null, credit: null };
    }

    const credit = price.stars ? this.creditFor(price.stars) : null;
    let holdReason = null;

    if (!price.stars || !(credit > 0)) {
      holdReason = 'no_price';
    } else if (price.rare) {
      holdReason = 'rare_model';
    } else if (!this.isWithinCap(collection, price.stars) || credit > settings().autoCreditMax) {
      // The collection's own cap, or the general limit for an automatic credit.
      holdReason = 'above_cap';
    }

    return { holdReason, stars: price.stars, credit, listings: price.listings };
  }

  // A collectible another user sent to the account. Applied once per gift
  // (its message id), so a repeated call - an update and the reconciliation
  // at start-up - changes nothing.
  async handleIncomingGift(gift) {
    if (await MarketGift.findOne({ where: { msg_id: gift.msgId } })) {
      return null;
    }

    const user = gift.fromTelegramId
      ? await User.findOne({ where: { telegram_id: gift.fromTelegramId } })
      : null;
    const collection = await MarketCollection.findOne({ where: { gift_id: String(gift.giftId) } });
    const assessment = user
      ? await this.assessDeposit(collection, gift.giftId, gift.details?.model)
      : { holdReason: 'unknown_sender', stars: null, credit: null };
    const holdReason = assessment.holdReason;
    const floorStars = assessment.stars;
    const amount = holdReason ? null : assessment.credit;

    try {
      return await Storage.db.sequelize.transaction(async (t) => {
        const row = await MarketGift.create({
          msg_id: gift.msgId,
          slug: gift.slug,
          gift_id: String(gift.giftId),
          title: gift.title,
          number: gift.number,
          details: gift.details || {},
          from_telegram_id: gift.fromTelegramId,
          user_id: user?.id || null,
          status: holdReason ? STATUS_HELD : STATUS_CREDITED,
          hold_reason: holdReason,
          credit_amount: holdReason ? null : amount,
          credit_stars: holdReason ? null : floorStars,
          transfer_stars: gift.transferStars,
          can_transfer_at: gift.canTransferAt,
          received_at: gift.receivedAt || new Date(),
        }, { transaction: t });

        if (!holdReason) {
          const deposit = await Transactions().increase(user.id, amount, DEPOSIT_REASON, {
            status: 'completed',
            market_gift_id: row.id,
            gift_slug: gift.slug,
            gift_name: gift.title,
            market_floor_stars: floorStars,
            stars_usd: settings().starsSellUsd,
            discount_percent: settings().depositDiscountPercent,
          }, true, t);

          await row.update({ deposit_transaction_id: deposit.transaction.id }, { transaction: t });
        }

        Audit.log(holdReason ? 'gift_market.deposit.held' : 'gift_market.deposit.credited', null, {
          marketGiftId: row.id,
          slug: gift.slug,
          userId: user?.id || null,
          fromTelegramId: gift.fromTelegramId,
          amount,
          holdReason,
        });

        return row;
      });
    } catch (error) {
      // The same gift handled at the same moment by the update and the
      // reconciliation: the unique message id let one through.
      if (error.name === 'SequelizeUniqueConstraintError') {
        return null;
      }

      throw error;
    }
  }

  // An admin credits a held gift to its sender at the current price,
  // whatever the collection rules say.
  async creditHeldGift(id, moderatorId = null) {
    const row = await MarketGift.findByPk(Number(id));

    if (!row || row.status !== STATUS_HELD) {
      throw AppError.conflict('Only a held gift can be credited');
    }

    const user = row.from_telegram_id ? await User.findOne({ where: { telegram_id: row.from_telegram_id } }) : null;

    if (!user) {
      throw AppError.conflict('The sender has no account on the platform');
    }

    const collection = await MarketCollection.findOne({ where: { gift_id: row.gift_id } })
      || await this.addCollectionFromCatalog(row.gift_id);
    // The model's price when the market has one, else the collection's.
    const modelPrice = await this.giftPrice(row.gift_id, row.details?.model).catch(() => ({ stars: null }));
    const floorStars = modelPrice.stars || await this.freshFloor(collection);
    const amount = floorStars ? this.creditFor(floorStars) : 0;

    if (!(amount > 0)) {
      throw AppError.conflict('This collection has no market price right now');
    }

    return Storage.db.sequelize.transaction(async (t) => {
      const locked = await MarketGift.findByPk(row.id, { transaction: t, lock: t.LOCK.UPDATE });

      if (locked.status !== STATUS_HELD) {
        throw AppError.conflict('Only a held gift can be credited');
      }

      const deposit = await Transactions().increase(user.id, amount, DEPOSIT_REASON, {
        status: 'completed',
        market_gift_id: locked.id,
        gift_slug: locked.slug,
        gift_name: locked.title,
        market_floor_stars: floorStars,
        stars_usd: settings().starsSellUsd,
        discount_percent: settings().depositDiscountPercent,
        credited_by: moderatorId,
      }, true, t);

      await locked.update({
        status: STATUS_CREDITED,
        hold_reason: null,
        user_id: user.id,
        credit_amount: amount,
        credit_stars: floorStars,
        deposit_transaction_id: deposit.transaction.id,
      }, { transaction: t });

      Audit.log('gift_market.deposit.credited_by_admin', null, { marketGiftId: locked.id, userId: user.id, amount, moderatorId });
      return locked;
    });
  }

  // Whether the deposit screen offers gifts, and where to send them. Fast (no
  // request to Telegram after the first): the screen shows the gift tab from
  // it, and loads the player's gifts separately (getPlayerDepositGifts).
  async getDepositInfo() {
    if (!this.isEnabled()) {
      return { available: false, account: null, collections_count: 0 };
    }

    const me = await this.client.getMe().catch(() => null);
    const count = await MarketCollection.count({ where: { deposit_enabled: true } });

    return {
      available: Boolean(me?.username) && count > 0,
      account: me?.username || null,
      collections_count: count,
    };
  }

  // The player's own collectibles with what each would bring. gifts_visible
  // false: the profile could not be read (an empty list with true: nothing
  // collectible on it).
  async getPlayerDepositGifts(user) {
    if (!this.isEnabled() || !user?.telegram_id) {
      return { gifts: [], gifts_visible: false };
    }

    const player = await this.playerGifts(user.telegram_id);
    return { gifts: player.gifts, gifts_visible: player.visible };
  }

  // The collectibles on the player's Telegram profile, priced like a
  // deposit. Only gifts the player shows on the profile are visible to the
  // bot.
  async playerGifts(telegramUserId) {
    let owned;

    try {
      const result = await require('../TelegramPayments').callBotApi('getUserGifts', {
        user_id: Number(telegramUserId),
        exclude_unlimited: true,
        exclude_limited_upgradable: true,
        exclude_limited_non_upgradable: true,
        exclude_from_blockchain: true,
        limit: 100,
      });
      owned = (result?.gifts || []).filter((item) => item?.type === 'unique' && item.gift && !item.gift.is_burned);
    } catch (error) {
      // Telegram does not know a player who never wrote to the bot (they
      // opened the app straight from a link): expected, not a failure.
      if (!/user not found/i.test(error?.message || '')) this.logFailure('player_gifts', error);
      return { gifts: [], visible: false };
    }

    const collections = new Map(
      (await MarketCollection.findAll({
        where: { gift_id: { [Op.in]: [...new Set(owned.map((item) => String(item.gift.gift_id)))] } }
      })).map((collection) => [collection.gift_id, collection])
    );
    const gifts = [];

    for (const item of owned.slice(0, MAX_PLAYER_GIFTS)) {
      const gift = item.gift;
      const giftId = String(gift.gift_id);
      const assessment = await this.assessDeposit(collections.get(giftId), giftId, gift.model?.name);

      gifts.push({
        slug: gift.name,
        title: gift.number ? `${gift.base_name} #${gift.number}` : gift.base_name,
        model: gift.model?.name || null,
        backdrop: gift.backdrop?.name || null,
        // Preview of the model (path relative to the API) and the backdrop's
        // colours, to draw the gift as Telegram does.
        image: (() => {
          const pictureId = this.registerPicture(gift.model?.sticker?.thumbnail);
          return pictureId ? `media/gifts/${pictureId}` : null;
        })(),
        backdrop_colors: gift.backdrop?.colors
          ? { center: cssColor(gift.backdrop.colors.center_color), edge: cssColor(gift.backdrop.colors.edge_color) }
          : null,
        // accepted: credited on arrival with `credit`; review: a moderator
        // decides (rare model, above the cap, no price); not_accepted: the
        // collection is not taken.
        status: !assessment.holdReason
          ? 'accepted'
          : assessment.holdReason === 'collection_not_accepted' ? 'not_accepted' : 'review',
        credit: assessment.holdReason ? null : assessment.credit,
        // A rough value for gifts that are not credited automatically.
        estimate: assessment.holdReason && assessment.stars ? this.creditFor(assessment.stars) : null,
      });
    }

    gifts.sort((a, b) => (b.credit ?? b.estimate ?? 0) - (a.credit ?? a.estimate ?? 0));
    return { gifts, visible: true };
  }

  // ---------------------------------------------------------------- withdrawals

  // The account's username: players send deposits to it and must have
  // written to it before a withdrawal. Null when it is not available.
  async accountUsername() {
    if (!this.isEnabled()) return null;
    const me = await this.client.getMe().catch(() => null);
    return me?.username || null;
  }

  isMarketGiftId(value) {
    return String(value || '').startsWith(MARKET_ID_PREFIX);
  }

  // "market-<collection id>" (any model) or "market-<collection id>-m<model
  // document id>" (that model).
  parseMarketGiftId(value) {
    const match = /^market-(\d{1,32})(?:-m(-?\d{1,32}))?$/.exec(String(value || ''));
    return match ? { giftId: match[1], modelDocumentId: match[2] || null } : null;
  }

  // What a collection offers for withdrawal: one entry per model, the
  // cheapest listing of the model that can be paid in Stars, cheapest first.
  async withdrawOffers(collection) {
    const cached = this.offersCache.get(collection.gift_id);

    if (cached && Date.now() - cached.at < FLOOR_TTL_MS) {
      return cached.offers;
    }

    const { listings } = await this.client.cheapestListings(collection.gift_id, OFFER_LISTINGS, { starsOnly: true });
    const byModel = new Map();

    for (const listing of listings) {
      const modelDocumentId = listing.details?.model_document_id;
      if (modelDocumentId && !byModel.has(modelDocumentId)) {
        byModel.set(modelDocumentId, listing);
      }
    }

    // The list does not wait for pictures: each is read when the player's
    // screen asks for it (media/gifts/listing-<slug>).
    const offers = [...byModel.entries()].slice(0, MAX_OFFER_MODELS).map(([modelDocumentId, listing]) => ({
      modelDocumentId,
      model: listing.details.model || null,
      stars: listing.stars,
      image: `media/gifts/${this.allowListingPicture(listing.slug)}`,
      backdrop_colors: listing.details.backdrop_colors || null,
    }));

    this.offersCache.set(collection.gift_id, { at: Date.now(), offers });
    return offers;
  }

  // Step one of a withdrawal: the open collections, each with its price "from"
  // (the background pass keeps it), most listed first. Models come next,
  // for the one collection the player opens (modelsForPlayers).
  async collectionsForPlayers() {
    if (!this.isEnabled()) {
      return [];
    }

    const collections = await MarketCollection.findAll({ where: { withdraw_enabled: true } });
    const now = Date.now();

    return collections
      .filter((collection) => collection.buy_stars > 0
        && collection.floor_at && now - new Date(collection.floor_at).getTime() < LISTED_PRICE_MAX_AGE_MS
        && this.isWithinCap(collection, collection.buy_stars))
      .sort((a, b) => (b.listings || 0) - (a.listings || 0))
      .map((collection) => ({
        id: `${MARKET_ID_PREFIX}${collection.gift_id}`,
        name: collection.title,
        price_from: this.withdrawPriceFor(collection.buy_stars),
        listings: collection.listings,
        image: `media/gifts/${COLLECTION_PICTURE_PREFIX}${collection.gift_id}`,
      }));
  }

  // Step two: the models of one collection, read now (cached 10 minutes).
  async modelsForPlayers(marketCollectionId) {
    const parsed = this.parseMarketGiftId(marketCollectionId);
    const collection = parsed && this.isEnabled()
      ? await MarketCollection.findOne({ where: { gift_id: parsed.giftId, withdraw_enabled: true } })
      : null;

    if (!collection) {
      throw AppError.notFound('This collection is not available for withdrawal');
    }

    const offers = await this.withdrawOffers(collection);

    return offers
      .filter((offer) => this.isWithinCap(collection, offer.stars))
      .map((offer) => ({
        id: `${MARKET_ID_PREFIX}${collection.gift_id}-m${offer.modelDocumentId}`,
        name: collection.title,
        model: offer.model,
        emoji: '\u{1F381}',
        image: offer.image,
        backdrop_colors: offer.backdrop_colors,
        price: this.withdrawPriceFor(offer.stars),
      }))
      .sort((a, b) => a.price - b.price);
  }

  // The price of a withdrawal request, fixed at the moment of the request:
  // the cheapest listing payable in Stars (of the chosen model, if any).
  async quoteWithdrawal(marketGiftId) {
    if (!this.isEnabled()) {
      throw AppError.conflict('Gift withdrawals through the market are not available');
    }

    const parsed = this.parseMarketGiftId(marketGiftId);
    const collection = parsed
      ? await MarketCollection.findOne({ where: { gift_id: parsed.giftId, withdraw_enabled: true } })
      : null;

    if (!collection) {
      throw AppError.notFound('This gift is not available for withdrawal');
    }

    let buyStars;
    let model = null;

    if (parsed.modelDocumentId) {
      const { listings } = await this.client.cheapestListings(collection.gift_id, LISTINGS_PER_LOOKUP, {
        starsOnly: true,
        modelDocumentId: parsed.modelDocumentId,
      });
      buyStars = listings.length ? Math.min(...listings.map((listing) => listing.stars)) : null;
      model = listings[0]?.details?.model || null;
    } else {
      // Priced by what the platform can buy with Stars, not the TON-only floor.
      buyStars = await this.freshBuyPrice(collection);
    }

    if (!buyStars || !this.isWithinCap(collection, buyStars)) {
      throw AppError.conflict('This gift has no market price right now');
    }

    return {
      giftId: collection.gift_id,
      title: collection.title,
      model,
      modelDocumentId: parsed.modelDocumentId,
      floorStars: buyStars,
      maxStars: this.maxStarsFor(buyStars),
      price: this.withdrawPriceFor(buyStars),
    };
  }

  // Delivers an approved request. Returns the payout details to store on it.
  // Errors: AppError (nothing happened), or an error with
  // payoutMayHaveBeenSent (a payment or transfer got no answer).
  async payWithdrawal(request) {
    const data = request.reason_data || {};
    const giftId = String(data.market_gift_id || '');
    const telegramUserId = data.telegram_user_id;
    const maxStars = Number(data.market_max_stars);
    // Set when the player chose a model.
    const model = data.market_model || null;
    const modelDocumentId = data.market_model_document_id || null;

    if (!giftId || !telegramUserId || !(maxStars > 0)) {
      throw AppError.badRequest('Withdraw request gift details are missing');
    }

    const fromStock = await this.payFromStock(request.id, giftId, telegramUserId, model);

    if (fromStock) {
      return fromStock;
    }

    return this.payByPurchase(giftId, telegramUserId, maxStars, modelDocumentId);
  }

  // A deposited gift of the collection (and of the model, if one was
  // chosen), if one can be passed on now.
  async payFromStock(requestId, giftId, telegramUserId, model = null) {
    const row = await Storage.db.sequelize.transaction(async (t) => {
      const candidate = await MarketGift.findOne({
        where: {
          gift_id: giftId,
          status: STATUS_CREDITED,
          ...(model ? { details: { model } } : {}),
          [Op.or]: [{ can_transfer_at: null }, { can_transfer_at: { [Op.lte]: new Date() } }],
        },
        order: [['received_at', 'ASC']],
        transaction: t,
        lock: t.LOCK.UPDATE,
        skipLocked: true,
      });

      if (candidate) {
        await candidate.update({ status: STATUS_RESERVED, reserved_transaction_id: requestId }, { transaction: t });
      }

      return candidate;
    });

    if (!row) {
      return null;
    }

    try {
      const { stars } = await this.client.transferToUser(row.msg_id, telegramUserId, row.transfer_stars || 0);
      await row.update({ status: STATUS_SENT });
      Audit.log('gift_market.withdraw.from_stock', null, { requestId, marketGiftId: row.id, slug: row.slug });

      return {
        payout_currency: 'GIFT',
        payout_source: 'stock',
        payout_gift_name: row.slug,
        payout_stars: stars,
      };
    } catch (error) {
      if (error.payoutMayHaveBeenSent) {
        // Stays reserved: an admin finds out whether it left.
        throw error;
      }

      await row.update({ status: STATUS_CREDITED, reserved_transaction_id: null });

      if (error.code === 'recipient_unknown') {
        throw AppError.conflict('The player must write to the gift account first', [{ path: 'code', message: 'recipient_unknown' }]);
      }

      // This gift cannot go right now; the market still can.
      this.logFailure('stock_transfer', error);
      return null;
    }
  }

  async payByPurchase(giftId, telegramUserId, maxStars, modelDocumentId = null) {
    const { listings } = await this.client.cheapestListings(giftId, LISTINGS_PER_LOOKUP, {
      starsOnly: true,
      ...(modelDocumentId ? { modelDocumentId } : {}),
    });
    const affordable = listings.filter((listing) => listing.stars <= maxStars);

    for (const listing of affordable) {
      try {
        const { stars } = await this.client.buyForUser(listing.slug, telegramUserId, maxStars);
        Audit.log('gift_market.withdraw.bought', null, { giftId, slug: listing.slug, stars, telegramUserId });

        return {
          payout_currency: 'GIFT',
          payout_source: 'market',
          payout_gift_name: listing.slug,
          payout_stars: stars,
        };
      } catch (error) {
        if (error.payoutMayHaveBeenSent) {
          throw error;
        }

        if (error.code === 'recipient_unknown') {
          throw AppError.conflict('The player must write to the gift account first', [{ path: 'code', message: 'recipient_unknown' }]);
        }

        // Sold to someone else or repriced: try the next listing.
        this.logFailure('purchase', error);
      }
    }

    const cheapest = listings.length ? Math.min(...listings.map((listing) => listing.stars)) : null;

    throw AppError.conflict(
      cheapest
        ? `The market price rose to ${cheapest} Stars, above the ${maxStars} allowed for this request`
        : 'Nothing of this gift is on sale right now',
      [{ path: 'code', message: 'market_price_changed' }]
    );
  }

  // ---------------------------------------------------------------- admin

  async getStatus() {
    const enabled = this.isEnabled();
    let account = null;
    let stars = null;
    let error = null;

    if (enabled) {
      try {
        account = await this.client.getMe();
        stars = await this.client.starsBalance();
      } catch (failure) {
        error = failure.message || String(failure);
      }
    }

    const collections = await MarketCollection.findAll({ order: [['title', 'ASC']] });
    const gifts = await MarketGift.findAll({ order: [['id', 'DESC']], limit: 200 });

    return {
      enabled,
      account,
      stars,
      error,
      rates: {
        stars_buy_usd: settings().starsBuyUsd,
        stars_sell_usd: settings().starsSellUsd,
        withdraw_markup_percent: settings().withdrawMarkupPercent,
        deposit_discount_percent: settings().depositDiscountPercent,
        price_tolerance_percent: settings().priceTolerancePercent,
      },
      collections: collections.map((collection) => ({
        gift_id: collection.gift_id,
        title: collection.title,
        enabled: collection.deposit_enabled && collection.withdraw_enabled,
        deposit_enabled: collection.deposit_enabled,
        withdraw_enabled: collection.withdraw_enabled,
        max_stars: collection.max_stars,
        floor_stars: collection.floor_stars,
        buy_stars: collection.buy_stars,
        listings: collection.listings,
        floor_at: collection.floor_at,
        deposit_credit: collection.floor_stars > 0 ? this.creditFor(collection.floor_stars) : null,
        withdraw_price: collection.buy_stars > 0 ? this.withdrawPriceFor(collection.buy_stars) : null,
      })),
      gifts: gifts.map((gift) => ({
        id: gift.id,
        slug: gift.slug,
        link: `https://t.me/nft/${gift.slug}`,
        title: gift.number ? `${gift.title} #${gift.number}` : gift.title,
        status: gift.status,
        hold_reason: gift.hold_reason,
        from_telegram_id: gift.from_telegram_id,
        user_id: gift.user_id,
        credit_amount: gift.credit_amount,
        received_at: gift.received_at,
      })),
    };
  }

  // Collections on resale, to pick from.
  async getCatalog() {
    if (!this.isEnabled()) {
      throw AppError.conflict('The gift market account is not set up');
    }

    const catalog = await this.client.listCollections();
    return catalog.sort((a, b) => b.onResale - a.onResale);
  }

  async addCollectionFromCatalog(giftId) {
    const entry = (await this.client.listCollections()).find((item) => item.giftId === String(giftId));

    if (!entry) {
      throw AppError.notFound('This collection is not on Telegram\'s market');
    }

    const [collection] = await MarketCollection.findOrCreate({
      where: { gift_id: entry.giftId },
      defaults: { title: entry.title },
    });

    return collection;
  }

  // settings: { gift_id, deposit_enabled?, withdraw_enabled?, max_stars? }
  async saveCollection(input) {
    const giftId = String(input.gift_id || '');

    if (!/^\d{1,32}$/.test(giftId)) {
      throw AppError.badRequest('gift_id is invalid');
    }

    const collection = await MarketCollection.findOne({ where: { gift_id: giftId } })
      || await this.addCollectionFromCatalog(giftId);
    const patch = {};

    // One list for both ways: a collection that is accepted is also given
    // out, so deposited gifts serve withdrawals. `enabled` switches both.
    if (typeof input.enabled === 'boolean') {
      patch.deposit_enabled = input.enabled;
      patch.withdraw_enabled = input.enabled;
    }
    if (typeof input.deposit_enabled === 'boolean') patch.deposit_enabled = input.deposit_enabled;
    if (typeof input.withdraw_enabled === 'boolean') patch.withdraw_enabled = input.withdraw_enabled;
    if (input.max_stars === null || Number.isInteger(input.max_stars)) {
      patch.max_stars = input.max_stars > 0 ? input.max_stars : null;
    }

    await collection.update(patch);

    if (collection.deposit_enabled || collection.withdraw_enabled) {
      await this.refreshFloor(collection).catch((error) => this.logFailure('floor', error));
    }

    return collection;
  }
}

module.exports = new GiftMarketService();
module.exports.DEPOSIT_REASON = DEPOSIT_REASON;
module.exports.MARKET_ID_PREFIX = MARKET_ID_PREFIX;
