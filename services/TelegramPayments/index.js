const axios = require('axios');
const { Telegram } = require('telegraf');

const Config = require('../Config').data;
const Storage = require('../Storage');
const Transactions = require('../../controllers/Transactions');
const Audit = require('../Audit');
const AppError = require('../HttpError');
const Pricing = require('../Pricing');

const User = Storage.db.user;

const POLL_TIMEOUT_SECONDS = 25;
const POLL_RETRY_DELAY_MS = 5000;
const INVOICE_CURRENCY = 'XTR';
const INVOICE_TITLE = 'Balance top-up';
const INVOICE_DESCRIPTION = 'Top up your in-game balance using Telegram Stars.';
const INVOICE_LABEL = 'Balance top-up';
const INVOICE_PREFIX = 'topup';
const GIFTS_CACHE_TTL_MS = 5 * 60_000;
const MAX_GIFTS = 24;
const IMAGE_CONTENT_TYPES = {
  webp: 'image/webp',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
};

class TelegramPaymentsService {
  constructor() {
    this.offset = 0;
    this.isPolling = false;
    this.telegramClient = null;
    this.giftsCache = null;
    this.giftImages = new Map();
  }

  // Gifts the bot can send as a withdrawal, cheapest first. The bot pays for
  // them with its own Stars balance, which is what Stars deposits fill.
  //
  // Only upgradable gifts are offered, and they are sent with the upgrade
  // prepaid: a plain gift from a bot can only be displayed, while an upgraded
  // one becomes a collectible the player can transfer or sell. `starCount` is
  // therefore the full cost to the bot: the gift plus its upgrade.
  async getAvailableGifts() {
    if (this.giftsCache && (Date.now() - this.giftsCache.fetchedAt) < GIFTS_CACHE_TTL_MS) {
      return this.giftsCache.value;
    }

    const result = await this.callBotApi('getAvailableGifts', {});
    const allGifts = result?.gifts || [];
    const thumbnails = new Map();

    for (const gift of allGifts) {
      const fileId = gift?.sticker?.thumbnail?.file_id;

      if (gift?.id && fileId) {
        thumbnails.set(String(gift.id), fileId);
      }
    }

    const value = allGifts
      .filter(isSendableGift)
      .map((gift) => ({
        id: String(gift.id),
        emoji: gift.sticker?.emoji || '\u{1F381}',
        // Served by the platform (see getGiftImage): Telegram file links
        // contain the bot token and must never reach the browser.
        image: thumbnails.has(String(gift.id)) ? `media/gifts/${encodeURIComponent(String(gift.id))}` : null,
        starCount: Number(gift.star_count) + Number(gift.upgrade_star_count),
        upgradeStarCount: Number(gift.upgrade_star_count),
        price: Pricing.getBalancePriceForStars(Number(gift.star_count) + Number(gift.upgrade_star_count)),
      }))
      .sort((a, b) => a.starCount - b.starCount)
      .slice(0, MAX_GIFTS);

    this.giftsCache = {
      fetchedAt: Date.now(),
      value,
      thumbnails
    };

    return value;
  }

  // Returns the picture of a gift from Telegram's catalogue as
  // { buffer, contentType }, or null for an unknown gift. Pictures are kept in
  // memory: there are a few dozen of them and they do not change.
  async getGiftImage(giftId) {
    const id = String(giftId);

    if (this.giftImages.has(id)) {
      return this.giftImages.get(id);
    }

    await this.getAvailableGifts();
    const fileId = this.giftsCache?.thumbnails?.get(id);

    if (!fileId) {
      return null;
    }

    const file = await this.callBotApi('getFile', { file_id: fileId });
    const image = await this.downloadFile(file.file_path);

    this.giftImages.set(id, image);

    return image;
  }

  async downloadFile(filePath) {
    let response;

    try {
      response = await axios.get(
        `https://api.telegram.org/file/bot${Config.telegram.secret}/${filePath}`,
        { responseType: 'arraybuffer', timeout: 15000 }
      );
    } catch (error) {
      // The axios error carries the request URL, which contains the bot
      // token; rethrow without it so it never reaches the logs.
      throw new Error(`Telegram file download failed (${error.code || error.response?.status || 'error'}): ${filePath}`);
    }

    const extension = String(filePath).split('.').pop().toLowerCase();

    return {
      buffer: Buffer.from(response.data),
      contentType: IMAGE_CONTENT_TYPES[extension] || 'application/octet-stream',
    };
  }

  async getGiftById(giftId) {
    const gifts = await this.getAvailableGifts();
    return gifts.find((gift) => gift.id === String(giftId)) || null;
  }

  async sendGift(telegramUserId, giftId) {
    try {
      return await this.callBotApi('sendGift', {
        user_id: Number(telegramUserId),
        gift_id: String(giftId),
        // The upgrade is paid from the bot's balance, so the player receives
        // a gift they can turn into a transferable collectible for free.
        pay_for_upgrade: true,
      });
    } catch (error) {
      // Telegram answered with an error (typically: not enough Stars on the
      // bot, or the gift has sold out): nothing was sent.
      if (typeof error.response?.error_code === 'number') {
        throw AppError.conflict(`Telegram refused to send the gift: ${error.message}`);
      }

      // No answer (timeout, lost connection): the gift may have been bought
      // and sent. Sending again could pay twice.
      const uncertain = AppError.conflict(`The gift may have been sent: ${error.message}`);
      uncertain.payoutMayHaveBeenSent = true;
      throw uncertain;
    }
  }

  async createTopUpInvoice(user, balanceAmount) {
    // Stars are priced from config only, so this path never waits on market rates.
    const quote = Pricing.getStarsQuote(balanceAmount);
    const normalizedAmount = normalizeInvoiceAmount(quote.amount);
    const normalizedBalanceAmount = Number(quote.balanceAmount);

    if (!user?.telegram_id) {
      throw AppError.conflict('Telegram account is required for invoice payments');
    }

    const payload = buildInvoicePayload(user.id, normalizedBalanceAmount, normalizedAmount);

    const invoiceUrl = await this.callBotApi('createInvoiceLink', {
      title: INVOICE_TITLE,
      description: INVOICE_DESCRIPTION,
      payload,
      provider_token: '',
      currency: INVOICE_CURRENCY,
      prices: [
        {
          label: INVOICE_LABEL,
          amount: normalizedAmount
        }
      ]
    });

    Audit.log('telegram.invoice.created', null, {
      userId: user.id,
      telegramId: user.telegram_id,
      balanceAmount: normalizedBalanceAmount,
      amount: normalizedAmount,
      payload
    });

    return {
      invoiceUrl,
      payload,
      balanceAmount: normalizedBalanceAmount,
      amount: normalizedAmount,
      currency: INVOICE_CURRENCY
    };
  }

  async pollUpdates() {
    if (this.isPolling) {
      return;
    }

    this.isPolling = true;
    Audit.log('telegram.invoice.listener.started', null);

    const loop = async () => {
      try {
        const updates = await this.callBotApi('getUpdates', {
          offset: this.offset,
          timeout: POLL_TIMEOUT_SECONDS,
          allowed_updates: ['pre_checkout_query', 'message', 'business_connection']
        });

        if (Array.isArray(updates)) {
          for (const update of updates) {
            // The offset moves only after the update is handled. Telegram
            // treats a higher offset as confirmation, so advancing it first
            // would drop a paid invoice whenever handling fails.
            await this.handleUpdate(update);
            this.offset = Math.max(this.offset, Number(update.update_id || 0) + 1);
          }
        }
      } catch (error) {
        Audit.log('telegram.invoice.listener.failed', null, {
          error: error.message || String(error)
        });
        setTimeout(loop, POLL_RETRY_DELAY_MS);
        return;
      }

      setImmediate(loop);
    };

    void loop();
  }

  async handleUpdate(update) {
    if (update?.pre_checkout_query) {
      await this.handlePreCheckoutQuery(update.pre_checkout_query);
      return;
    }

    if (update?.message?.successful_payment) {
      await this.handleSuccessfulPayment(update.message);
      return;
    }

    if (update?.message?.refunded_payment) {
      await this.handleRefundedPayment(update.message);
      return;
    }

    // Writing to the bot (or starting it) lets it write back again.
    if (update?.message?.chat?.type === 'private' && update.message.from?.id) {
      await require('../Notifier').unblock(update.message.from.id);
    }

    if (update?.message && await require('../BotWelcome').handleMessage(update.message, (method, payload) => this.callBotApi(method, payload))) {
      return;
    }

    if (update?.business_connection) {
      // The gift stock account connected the bot, changed its rights or left.
      await require('../GiftStock').handleBusinessConnection(update.business_connection);
    }
  }

  async handlePreCheckoutQuery(preCheckoutQuery) {
    try {
      const invoice = parseInvoicePayload(preCheckoutQuery.invoice_payload);
      const user = await User.findOne({
        where: {
          id: invoice.userId
        }
      });

      if (!user || !user.telegram_id || Number(user.telegram_id) !== Number(preCheckoutQuery.from?.id)) {
        throw AppError.conflict('Invoice user mismatch');
      }

      if (preCheckoutQuery.currency !== INVOICE_CURRENCY) {
        throw AppError.badRequest('Invoice currency is invalid');
      }

      if (Number(preCheckoutQuery.total_amount) !== invoice.amount) {
        throw AppError.badRequest('Invoice amount is invalid');
      }

      await this.callBotApi('answerPreCheckoutQuery', {
        pre_checkout_query_id: preCheckoutQuery.id,
        ok: true
      });
    } catch (error) {
      Audit.log('telegram.invoice.pre_checkout_rejected', null, {
        error: error.message || String(error),
        queryId: preCheckoutQuery?.id || null
      });

      // A pre-checkout query must be answered within seconds, so retrying the
      // whole update later is pointless: never let this block the poll loop.
      try {
        await this.callBotApi('answerPreCheckoutQuery', {
          pre_checkout_query_id: preCheckoutQuery.id,
          ok: false,
          error_message: 'Payment validation failed. Please try again.'
        });
      } catch (answerError) {
        Audit.log('telegram.invoice.pre_checkout_answer_failed', null, {
          error: answerError.message || String(answerError),
          queryId: preCheckoutQuery?.id || null
        });
      }
    }
  }

  // A Stars payment refunded (a store refund through Telegram, or ours): the
  // credit is taken back from the player's balance.
  async handleRefundedPayment(message) {
    const refund = message.refunded_payment;
    if (refund.currency !== INVOICE_CURRENCY || !refund.telegram_payment_charge_id) {
      Audit.log('telegram.invoice.refund_skipped', null, { currency: refund.currency, chargeId: refund.telegram_payment_charge_id || null });
      return;
    }

    const outcome = await Transactions.applyStarsRefund({ chargeId: refund.telegram_payment_charge_id, stars: Number(refund.total_amount) || null });
    Audit.log(`telegram.invoice.refund_${outcome.status}`, null, {
      chargeId: refund.telegram_payment_charge_id,
      stars: refund.total_amount,
      telegramId: message.from?.id || message.chat?.id || null,
      userId: outcome.userId ?? null,
      amount: outcome.amount ?? null,
      balance: outcome.balance ?? null,
    });
  }

  // Throws only on transient failures (database, network): the poll loop then
  // keeps the offset and retries the same update. Payments that can never be
  // applied are logged and skipped so they do not block the queue.
  async handleSuccessfulPayment(message) {
    const payment = message.successful_payment;
    let invoice;

    try {
      invoice = parseInvoicePayload(payment.invoice_payload);
    } catch (error) {
      Audit.log('telegram.invoice.payment_skipped', null, {
        reason: 'invalid_payload',
        payload: payment.invoice_payload,
        chargeId: payment.telegram_payment_charge_id || null,
        telegramId: message.from?.id || null
      });
      return;
    }

    if (payment.currency !== INVOICE_CURRENCY) {
      Audit.log('telegram.invoice.payment_skipped', null, {
        reason: 'invalid_currency',
        currency: payment.currency,
        payload: payment.invoice_payload
      });
      return;
    }

    if (Number(payment.total_amount) !== invoice.amount) {
      Audit.log('telegram.invoice.payment_skipped', null, {
        reason: 'invalid_amount',
        totalAmount: payment.total_amount,
        payload: payment.invoice_payload
      });
      return;
    }

    // The duplicate check and the credit share one database transaction under
    // the user row lock, so a re-delivered update cannot be credited twice.
    const outcome = await Storage.db.sequelize.transaction(async (dbTransaction) => {
      const user = await User.findOne({
        where: {
          id: invoice.userId
        },
        transaction: dbTransaction,
        lock: dbTransaction.LOCK.UPDATE
      });

      if (!user || !user.telegram_id || Number(user.telegram_id) !== Number(message.from?.id)) {
        return { status: 'user_mismatch' };
      }

      const existingTransaction = await Transactions.findTelegramDepositByChargeId(
        payment.telegram_payment_charge_id,
        dbTransaction
      );

      if (existingTransaction) {
        return { status: 'duplicate', userId: existingTransaction.user_id };
      }

      const result = await Transactions.increase(user.id, invoice.balanceAmount, 'deposit', {
        source: 'telegram_invoice',
        balance_amount: invoice.balanceAmount,
        payment_amount: invoice.amount,
        payment_currency: INVOICE_CURRENCY,
        invoice_payload: payment.invoice_payload,
        telegram_payment_charge_id: payment.telegram_payment_charge_id,
        provider_payment_charge_id: payment.provider_payment_charge_id || null,
        telegram_user_id: Number(message.from.id)
      }, true, dbTransaction);

      return { status: 'applied', userId: user.id, balance: result.balance };
    });

    if (outcome.status === 'user_mismatch') {
      Audit.log('telegram.invoice.payment_skipped', null, {
        reason: 'user_mismatch',
        userId: invoice.userId,
        telegramId: message.from?.id || null,
        chargeId: payment.telegram_payment_charge_id
      });
      return;
    }

    if (outcome.status === 'duplicate') {
      Audit.log('telegram.invoice.payment_duplicate', null, {
        userId: outcome.userId,
        chargeId: payment.telegram_payment_charge_id
      });
      return;
    }

    Audit.log('telegram.invoice.payment_applied', null, {
      userId: outcome.userId,
      amount: invoice.amount,
      balanceAmount: invoice.balanceAmount,
      chargeId: payment.telegram_payment_charge_id,
      balance: outcome.balance
    });
  }

  async callBotApi(method, payload) {
    const telegram = this.getTelegramClient();

    try {
      if (method === 'createInvoiceLink') {
        return telegram.createInvoiceLink(payload);
      }

      if (method === 'answerPreCheckoutQuery') {
        return telegram.answerPreCheckoutQuery(
          payload.pre_checkout_query_id,
          payload.ok,
          payload.error_message
        );
      }

      if (method === 'getUpdates') {
        return telegram.getUpdates(
          Number(payload.timeout || POLL_TIMEOUT_SECONDS),
          Number(payload.limit || 100),
          Number(payload.offset || 0),
          payload.allowed_updates
        );
      }

      return telegram.callApi(method, payload);
    } catch (error) {
      Audit.log('telegram.api.request_failed', null, {
        method,
        error: error.message || String(error),
        response: safeSerialize(error.response?.data || error.cause || null),
      });
      throw new Error(error.message || `Telegram API method ${method} failed`);
    }
  }

  getTelegramClient() {
    if (!this.telegramClient) {
      this.telegramClient = new Telegram(Config.telegram.secret);
    }

    return this.telegramClient;
  }
}

function isSendableGift(gift) {
  if (!gift || !gift.id || !(Number(gift.star_count) > 0) || gift.is_premium) {
    return false;
  }

  // Not upgradable means not sellable: such a gift is not a withdrawal.
  if (!(Number(gift.upgrade_star_count) > 0)) {
    return false;
  }

  // Limited gifts: skip the ones that are sold out, globally or for this bot.
  if (typeof gift.remaining_count === 'number' && gift.remaining_count <= 0) {
    return false;
  }

  if (typeof gift.personal_remaining_count === 'number' && gift.personal_remaining_count <= 0) {
    return false;
  }

  return true;
}

function buildInvoicePayload(userId, balanceAmount, amount) {
  return `${INVOICE_PREFIX}:${userId}:${balanceAmount}:${amount}:${Date.now()}`;
}

function parseInvoicePayload(payload) {
  const [prefix, userIdRaw, balanceAmountRaw, amountRaw] = String(payload || '').split(':');
  const userId = Number(userIdRaw);
  const balanceAmount = Number(balanceAmountRaw);
  const amount = Number(amountRaw);

  if (
    prefix !== INVOICE_PREFIX ||
    !Number.isInteger(userId) ||
    userId <= 0 ||
    // Balance units in cents ("8.25"), never more precise.
    !Number.isFinite(balanceAmount) ||
    Math.abs(Math.round(balanceAmount * 100) - balanceAmount * 100) > 1e-6 ||
    balanceAmount <= 0 ||
    !Number.isInteger(amount) ||
    amount <= 0
  ) {
    throw AppError.badRequest('Invoice payload is invalid');
  }

  return {
    userId,
    balanceAmount,
    amount
  };
}

function normalizeInvoiceAmount(value) {
  const amount = Number(value);

  if (!Number.isInteger(amount) || amount <= 0) {
    throw AppError.badRequest('Invoice amount must be a positive integer');
  }

  return amount;
}

function safeSerialize(value) {
  if (typeof value === 'undefined') {
    return null;
  }

  if (typeof value === 'string') {
    return value;
  }

  try {
    return JSON.stringify(value);
  } catch (_error) {
    return String(value);
  }
}

module.exports = new TelegramPaymentsService();
