// The market account: a Telegram user account reached over MTProto (library
// mtcute). Receives deposited gifts, passes them on, and buys gifts on
// Telegram's resale market. Bots cannot use the market, hence a user account.
//
// A thin wrapper: Telegram objects in, plain objects out. The business rules
// live in ./index.js, which tests run against a fake of this module.

const Config = require('../Config');

// Thrown when Telegram answered and nothing happened (no money left).
class MarketRefusedError extends Error {
  constructor(message, code = null) {
    super(message);
    this.code = code;
  }
}

// Thrown when a payment or transfer was sent and no answer came: it may have
// gone through.
class MarketUncertainError extends Error {
  constructor(message) {
    super(message);
    this.payoutMayHaveBeenSent = true;
  }
}

function str(value) {
  return value === undefined || value === null ? '' : String(value);
}

// Telegram's colour (0xRRGGBB integer) as CSS, or null.
function cssColor(value) {
  return Number.isInteger(value) && value >= 0 ? `#${value.toString(16).padStart(6, '0')}` : null;
}

function attributesOf(gift) {
  const details = {};

  for (const attribute of gift.attributes || []) {
    if (attribute._ === 'starGiftAttributeModel') {
      details.model = attribute.name;
      // The market filters listings by it.
      details.model_document_id = attribute.document?.id !== undefined ? str(attribute.document.id) : null;
    }
    if (attribute._ === 'starGiftAttributeBackdrop') {
      details.backdrop = attribute.name;
      details.backdrop_colors = { center: cssColor(attribute.centerColor), edge: cssColor(attribute.edgeColor) };
    }
    if (attribute._ === 'starGiftAttributePattern') details.symbol = attribute.name;
  }

  return details;
}

function starsPrice(gift) {
  const amount = (gift.resellAmount || []).find((entry) => entry._ === 'starsAmount');
  return amount ? Number(str(amount.amount)) : null;
}

// An RPC error is Telegram's answer; anything else (timeout, lost
// connection) leaves the outcome unknown.
function isTelegramAnswer(error) {
  return Boolean(error && (error.constructor?.name === 'RpcError' || typeof error.code === 'number' && error.text));
}

// Requests go out one at a time with a gap, and a FLOOD_WAIT (Telegram asks
// to slow down) is waited out and retried. A burst - a screen of pictures, a
// price pass - would otherwise get the account slowed down or limited.
const MIN_GAP_MS = 400;
const MAX_FLOOD_WAIT_S = 60;
const FLOOD_RETRIES = 2;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function floodWaitSeconds(error) {
  const seconds = Number(error?.seconds ?? /FLOOD_WAIT_(\d+)/.exec(String(error?.text || error?.message || ''))?.[1]);
  return error?.code === 420 && Number.isFinite(seconds) ? seconds : null;
}

class MarketClient {
  constructor() {
    this.tg = null;
    this.me = null;
    this.starting = null;
    this.queue = Promise.resolve();
    this.lastCallAt = 0;
  }

  // Every request to Telegram goes through here.
  rpc(tg, request) {
    const turn = this.queue.then(async () => {
      const gap = this.lastCallAt + MIN_GAP_MS - Date.now();
      if (gap > 0) await sleep(gap);

      try {
        for (let attempt = 0; ; attempt += 1) {
          try {
            return await tg.call(request);
          } catch (error) {
            const wait = floodWaitSeconds(error);
            // A FLOOD_WAIT is refused, not done: retrying it never repeats
            // anything, payments included.
            if (wait === null || wait > MAX_FLOOD_WAIT_S || attempt >= FLOOD_RETRIES) throw error;
            await sleep(wait * 1000 + 500);
          }
        }
      } finally {
        this.lastCallAt = Date.now();
      }
    });

    this.queue = turn.catch(() => {});
    return turn;
  }

  get config() {
    return Config.data.giftMarket;
  }

  isConfigured() {
    const { apiId, apiHash, sessionPath } = this.config;
    return Boolean(apiId && apiHash && sessionPath && require('fs').existsSync(sessionPath));
  }

  // Connects with the saved session. onGift is called for every collectible
  // gift another user sends to the account.
  start(onGift) {
    if (!this.starting) {
      this.starting = this.connect(onGift).catch((error) => {
        this.starting = null;
        throw error;
      });
    }

    return this.starting;
  }

  async connect(onGift) {
    if (!this.isConfigured()) {
      throw new MarketRefusedError('The gift market account is not set up (TELEGRAM_API_ID, TELEGRAM_API_HASH, GIFT_MARKET_SESSION)');
    }

    const tg = await createClient(this.config);
    // Never asks for a code here: without a valid session this fails, and
    // the session is made by `npm run gift_market_login`.
    const me = await tg.start({
      phone: () => { throw new Error('The gift market session is not signed in: run npm run gift_market_login'); },
    });

    if (onGift) {
      tg.onRawUpdate.add(({ update }) => {
        const gift = update?._ === 'updateNewMessage' ? this.parseIncoming(update.message) : null;

        if (gift) {
          Promise.resolve(onGift(gift)).catch((error) => console.error('[gift-market] incoming gift failed', error));
        }
      });
    }

    this.tg = tg;
    this.me = { id: me.id, username: me.username || null, name: me.displayName };
    return this.me;
  }

  async client() {
    if (!this.tg) {
      await this.start();
    }

    return this.tg;
  }

  // A collectible received from another user, or null for anything else.
  parseIncoming(message) {
    const action = message?._ === 'messageService' ? message.action : null;

    if (!action || action._ !== 'messageActionStarGiftUnique' || message.out || !action.transferred) {
      return null;
    }

    const gift = action.gift;
    const from = action.fromId?.userId ?? message.fromId?.userId ?? message.peerId?.userId ?? null;

    return {
      msgId: message.id,
      slug: gift.slug,
      giftId: str(gift.giftId),
      title: gift.title,
      number: gift.num ?? null,
      details: attributesOf(gift),
      fromTelegramId: from ? Number(from) : null,
      receivedAt: new Date(message.date * 1000),
      transferStars: action.transferStars !== undefined ? Number(str(action.transferStars)) : null,
      canTransferAt: action.canTransferAt ? new Date(action.canTransferAt * 1000) : null,
    };
  }

  async getMe() {
    await this.client();
    return this.me;
  }

  async starsBalance() {
    const tg = await this.client();
    const status = await this.rpc(tg, { _: 'payments.getStarsStatus', peer: { _: 'inputPeerSelf' } });
    return Number(str(status.balance.amount));
  }

  // Collections that have collectibles on resale.
  async listCollections() {
    const tg = await this.client();
    const result = await this.rpc(tg, { _: 'payments.getStarGifts', hash: 0 });

    return (result.gifts || [])
      .filter((gift) => gift.availabilityResale)
      .map((gift) => ({
        giftId: str(gift.id),
        title: gift.title || str(gift.id),
        onResale: Number(str(gift.availabilityResale)),
        fromStars: gift.resellMinStars !== undefined ? Number(str(gift.resellMinStars)) : null,
      }));
  }

  // The cheapest listings of a collection, by their price in Stars. Many
  // sellers take TON only (tonOnly): Telegram still shows a Stars equivalent,
  // but such a listing cannot be bought with Stars. starsOnly asks for the
  // listings that can.
  // modelDocumentId narrows the listings to one model (see collectionModels).
  async cheapestListings(giftId, limit = 5, { starsOnly = false, modelDocumentId = null } = {}) {
    const { Long } = await loadCore();
    const tg = await this.client();
    const result = await this.rpc(tg, {
      _: 'payments.getResaleStarGifts',
      sortByPrice: true,
      ...(starsOnly ? { starsOnly: true } : {}),
      ...(modelDocumentId
        ? { attributes: [{ _: 'starGiftAttributeIdModel', documentId: Long.fromString(String(modelDocumentId)) }] }
        : {}),
      giftId: Long.fromString(String(giftId)),
      offset: '',
      limit,
    });

    return {
      count: result.count,
      listings: (result.gifts || [])
        .filter((gift) => gift._ === 'starGiftUnique' && starsPrice(gift) > 0 && !(starsOnly && gift.resaleTonOnly))
        .map((gift) => ({
          slug: gift.slug,
          stars: starsPrice(gift),
          tonOnly: Boolean(gift.resaleTonOnly),
          title: gift.title,
          number: gift.num ?? null,
          details: attributesOf(gift),
        })),
    };
  }

  // The models of a collection and how many of each are on resale. The
  // market filters by a model's document id, not its name.
  async collectionModels(giftId) {
    const { Long } = await loadCore();
    const tg = await this.client();
    const result = await this.rpc(tg, {
      _: 'payments.getResaleStarGifts',
      sortByPrice: true,
      // A zero hash asks for the attribute list and the counters.
      attributesHash: Long.ZERO,
      giftId: Long.fromString(String(giftId)),
      offset: '',
      limit: 1,
    });

    const listed = new Map(
      (result.counters || [])
        .filter((counter) => counter.attribute?._ === 'starGiftAttributeIdModel')
        .map((counter) => [str(counter.attribute.documentId), counter.count])
    );

    return (result.attributes || [])
      .filter((attribute) => attribute._ === 'starGiftAttributeModel')
      .map((attribute) => ({
        name: attribute.name,
        documentId: str(attribute.document?.id),
        listings: listed.get(str(attribute.document?.id)) || 0,
      }));
  }

  // Players must have written to the account: only then does it know them.
  async userPeer(telegramUserId) {
    const tg = await this.client();

    try {
      return await tg.resolvePeer(Number(telegramUserId));
    } catch (_error) {
      throw new MarketRefusedError('The player has not written to the gift account yet', 'recipient_unknown');
    }
  }

  // Buys a listing straight onto the player's account, if Telegram's price
  // is still at most maxStars.
  async buyForUser(slug, telegramUserId, maxStars) {
    const tg = await this.client();
    const toId = await this.userPeer(telegramUserId);
    const invoice = { _: 'inputInvoiceStarGiftResale', slug, toId };

    let form;
    try {
      form = await this.rpc(tg, { _: 'payments.getPaymentForm', invoice });
    } catch (error) {
      throw new MarketRefusedError(`Telegram refused the purchase: ${error.message || error}`, 'listing_gone');
    }

    const stars = (form.invoice?.prices || []).reduce((sum, price) => sum + Number(str(price.amount)), 0);

    if (!(stars > 0) || stars > maxStars) {
      throw new MarketRefusedError(`The listing costs ${stars} Stars, more than ${maxStars}`, 'price_changed');
    }

    await this.pay(tg, { _: 'payments.sendStarsForm', formId: form.formId, invoice });
    return { stars };
  }

  // Passes on a gift the account received (msgId of its service message).
  async transferToUser(msgId, telegramUserId, transferStars = 0) {
    const tg = await this.client();
    const toId = await this.userPeer(telegramUserId);
    const stargift = { _: 'inputSavedStarGiftUser', msgId };

    if (!(transferStars > 0)) {
      await this.pay(tg, { _: 'payments.transferStarGift', stargift, toId });
      return { stars: 0 };
    }

    const invoice = { _: 'inputInvoiceStarGiftTransfer', stargift, toId };
    let form;
    try {
      form = await this.rpc(tg, { _: 'payments.getPaymentForm', invoice });
    } catch (error) {
      throw new MarketRefusedError(`Telegram refused the transfer: ${error.message || error}`, 'transfer_refused');
    }

    await this.pay(tg, { _: 'payments.sendStarsForm', formId: form.formId, invoice });
    return { stars: transferStars };
  }

  async pay(tg, request) {
    try {
      await this.rpc(tg, request);
    } catch (error) {
      if (isTelegramAnswer(error)) {
        throw new MarketRefusedError(`Telegram refused: ${error.message || error}`, error.text || null);
      }

      throw new MarketUncertainError(`No answer from Telegram: ${error.message || error}`);
    }
  }

  // Collectibles on the account received from other users, newest first.
  async listReceivedGifts() {
    const tg = await this.client();
    const gifts = [];
    let offset = '';

    for (let page = 0; page < 20; page += 1) {
      const result = await this.rpc(tg, {
        _: 'payments.getSavedStarGifts',
        peer: { _: 'inputPeerSelf' },
        excludeUnlimited: true,
        offset,
        limit: 100,
      });

      for (const saved of result.gifts || []) {
        if (saved.gift?._ !== 'starGiftUnique' || !saved.msgId || !saved.fromId?.userId) continue;

        gifts.push({
          msgId: saved.msgId,
          slug: saved.gift.slug,
          giftId: str(saved.gift.giftId),
          title: saved.gift.title,
          number: saved.gift.num ?? null,
          details: attributesOf(saved.gift),
          fromTelegramId: Number(saved.fromId.userId),
          receivedAt: new Date(saved.date * 1000),
          transferStars: saved.transferStars !== undefined ? Number(str(saved.transferStars)) : null,
          canTransferAt: saved.canTransferAt ? new Date(saved.canTransferAt * 1000) : null,
        });
      }

      offset = result.nextOffset || '';
      if (!offset) break;
    }

    return gifts;
  }
}

// mtcute is an ES module; loaded on first use, so the backend starts (and the
// tests run) without it when the market is not set up.
let corePromise = null;
function loadCore() {
  corePromise = corePromise || import('@mtcute/core');
  return corePromise;
}

async function createClient({ apiId, apiHash, sessionPath }) {
  const { ObfuscatedPacketCodec, PaddedIntermediatePacketCodec } = await loadCore();
  const { TelegramClient, TcpTransport } = await import('@mtcute/node');

  // Obfuscated MTProto, as the official apps use: some networks cut off the
  // plain protocol.
  class ObfuscatedTcpTransport extends TcpTransport {
    packetCodec() {
      return new ObfuscatedPacketCodec(new PaddedIntermediatePacketCodec());
    }
  }

  return new TelegramClient({
    apiId,
    apiHash,
    storage: sessionPath,
    transport: new ObfuscatedTcpTransport(),
    logLevel: 1,
  });
}

module.exports = new MarketClient();
module.exports.MarketRefusedError = MarketRefusedError;
module.exports.MarketUncertainError = MarketUncertainError;
module.exports.createClient = createClient;
