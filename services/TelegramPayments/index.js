const { Op, Sequelize } = require('sequelize');
const { Telegram } = require('telegraf');

const Config = require('../Config').data;
const Storage = require('../Storage');
const Transactions = require('../../controllers/Transactions');
const Audit = require('../Audit');
const AppError = require('../HttpError');
const Pricing = require('../Pricing');

const User = Storage.db.user;
const Transaction = Storage.db.transaction;

const POLL_TIMEOUT_SECONDS = 25;
const POLL_RETRY_DELAY_MS = 5000;
const INVOICE_CURRENCY = 'XTR';
const INVOICE_TITLE = 'Balance top-up';
const INVOICE_DESCRIPTION = 'Top up your in-game balance using Telegram Stars.';
const INVOICE_LABEL = 'Balance top-up';
const INVOICE_PREFIX = 'topup';

class TelegramPaymentsService {
  constructor() {
    this.offset = 0;
    this.isPolling = false;
    this.telegramClient = null;
  }

  async createTopUpInvoice(user, balanceAmount) {
    const quote = await Pricing.getQuote(balanceAmount);
    const normalizedAmount = normalizeInvoiceAmount(quote.methods.stars.amount);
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
          allowed_updates: ['pre_checkout_query', 'message']
        });

        if (Array.isArray(updates)) {
          for (const update of updates) {
            this.offset = Math.max(this.offset, Number(update.update_id || 0) + 1);
            await this.handleUpdate(update);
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

      await this.callBotApi('answerPreCheckoutQuery', {
        pre_checkout_query_id: preCheckoutQuery.id,
        ok: false,
        error_message: 'Payment validation failed. Please try again.'
      });
    }
  }

  async handleSuccessfulPayment(message) {
    const payment = message.successful_payment;
    const invoice = parseInvoicePayload(payment.invoice_payload);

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

    const existingTransaction = await Transaction.findOne({
      where: {
        reason: 'deposit',
        [Op.and]: [
          Sequelize.where(
            Sequelize.json('reason_data.telegram_payment_charge_id'),
            payment.telegram_payment_charge_id
          )
        ]
      }
    });

    if (existingTransaction) {
      Audit.log('telegram.invoice.payment_duplicate', null, {
        userId: existingTransaction.user_id,
        chargeId: payment.telegram_payment_charge_id
      });
      return;
    }

    const user = await User.findOne({
      where: {
        id: invoice.userId
      }
    });

    if (!user || !user.telegram_id || Number(user.telegram_id) !== Number(message.from?.id)) {
      Audit.log('telegram.invoice.payment_skipped', null, {
        reason: 'user_mismatch',
        userId: invoice.userId,
        telegramId: message.from?.id || null
      });
      return;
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
    }, true);

    Audit.log('telegram.invoice.payment_applied', null, {
      userId: user.id,
      amount: invoice.amount,
      balanceAmount: invoice.balanceAmount,
      chargeId: payment.telegram_payment_charge_id,
      balance: result.balance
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
    !Number.isInteger(balanceAmount) ||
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
