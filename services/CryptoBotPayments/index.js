const axios = require('axios');
const https = require('https');

const Config = require('../Config').data;
const Transactions = require('../../controllers/Transactions');
const Audit = require('../Audit');
const AppError = require('../HttpError');
const Pricing = require('../Pricing');

const POLL_INTERVAL_MS = 5000;
// Invoices are checked in batches so that a long tail of unpaid ones can
// never push a paid invoice out of a single API response.
const INVOICE_BATCH_SIZE = 100;
// Extra time after the deadline before an unpaid request is given up on, to
// absorb clock differences and payments confirmed right at the deadline.
const EXPIRY_GRACE_MS = 10 * 60_000;
const SUPPORTED_ASSETS = new Set(['TON', 'USDT', 'TRX']);
const CRYPTOBOT_DEPOSIT_REASON = 'deposit_cryptobot';

class CryptoBotPaymentsService {
  constructor() {
    this.transport = null;
    this.isPolling = false;
  }

  async createDepositInvoice(userId, balanceAmount, asset) {
    if (!Config.cryptoBot.token) {
      throw AppError.conflict('Crypto Bot payments are not configured');
    }

    const normalizedAsset = String(asset || '').trim().toUpperCase();
    const swapTo = Config.cryptoBot.swapTo || '';

    if (!SUPPORTED_ASSETS.has(normalizedAsset)) {
      throw AppError.badRequest('Unsupported Crypto Bot asset');
    }

    const quote = await Pricing.getCryptoQuote(balanceAmount);
    // Invoices are issued with two decimals; round up so the invoice never
    // undercuts the quoted price.
    const amount = ceilToCents(quote.methods.cryptobot[normalizedAsset].amount);
    const ttlMs = Transactions.getDepositTtlMs(CRYPTOBOT_DEPOSIT_REASON);
    const expiresAt = new Date(Date.now() + ttlMs).toISOString();

    const payload = `cryptobot:${userId}:${normalizedAsset}:${Date.now()}`;

    const invoice = await this.callApi('createInvoice', {
      asset: normalizedAsset,
      amount: amount.toFixed(2),
      description: `Balance top-up with ${normalizedAsset}`,
      payload,
      allow_comments: false,
      allow_anonymous: false,
      // Converted on the app's balance after payment (see Config cryptoBot.swapTo).
      ...(swapTo && swapTo !== normalizedAsset ? { swap_to: swapTo } : {}),
      // Crypto Bot stops accepting payment after this, so an old invoice
      // cannot be paid later at an outdated rate.
      expires_in: Math.max(60, Math.round(ttlMs / 1000)),
    });

    Audit.log('cryptobot.invoice.created', null, {
      userId,
      asset: normalizedAsset,
      amount,
      balanceAmount: quote.balanceAmount,
      invoiceId: invoice.invoice_id,
      expiresAt,
    });

    return Transactions.createCryptoBotDepositRequest(
      userId, quote.balanceAmount, amount, normalizedAsset, invoice, expiresAt
    );
  }

  isConfigured() {
    return Boolean(Config.cryptoBot.token);
  }

  // Pays a withdrawal straight to the player's Crypto Bot account by Telegram
  // id. spendId makes the call idempotent on Crypto Bot's side: a repeated
  // request with the same id is not paid twice.
  async transferToUser({ telegramUserId, asset, amount, spendId }) {
    if (!this.isConfigured()) {
      throw AppError.conflict('Crypto Bot payments are not configured');
    }

    try {
      return await this.callApi('transfer', {
        user_id: Number(telegramUserId),
        asset: String(asset).toUpperCase(),
        amount: String(amount),
        spend_id: String(spendId),
      });
    } catch (error) {
      const reason = error.response?.data?.error?.name || error.message || 'unknown error';

      Audit.log('cryptobot.transfer.failed', null, {
        telegramUserId: Number(telegramUserId),
        asset,
        amount,
        spendId,
        error: reason,
      });

      throw AppError.conflict(`Crypto Bot refused the transfer: ${reason}`);
    }
  }

  async pollInvoices() {
    if (this.isPolling || !Config.cryptoBot.token) {
      return;
    }

    this.isPolling = true;
    Audit.log('cryptobot.listener.started', null);

    const loop = async () => {
      try {
        await this.checkPendingInvoices();
      } catch (error) {
        Audit.log('cryptobot.listener.failed', null, {
          error: error.message || String(error)
        });
      }

      setTimeout(loop, POLL_INTERVAL_MS);
    };

    void loop();
  }

  async checkPendingInvoices() {
    const pendingTransactions = await Transactions.getPendingCryptoBotDepositRequests();

    for (let index = 0; index < pendingTransactions.length; index += INVOICE_BATCH_SIZE) {
      const batch = pendingTransactions.slice(index, index + INVOICE_BATCH_SIZE);

      try {
        await this.checkInvoiceBatch(batch);
      } catch (error) {
        // One failing batch must not stop the batches behind it.
        Audit.log('cryptobot.listener.batch_failed', null, {
          error: error.message || String(error),
          firstTransactionId: batch[0]?.id || null,
          size: batch.length,
        });
      }
    }
  }

  async checkInvoiceBatch(batch) {
    const invoiceIds = batch
      .map((transaction) => Number(transaction.reason_data?.invoice_id))
      .filter((invoiceId) => Number.isInteger(invoiceId) && invoiceId > 0);

    const invoicesById = new Map();

    if (invoiceIds.length > 0) {
      const invoices = await this.callApi('getInvoices', {
        invoice_ids: invoiceIds.join(','),
        count: invoiceIds.length,
      });

      for (const invoice of extractInvoiceItems(invoices)) {
        invoicesById.set(Number(invoice.invoice_id), invoice);
      }
    }

    for (const transaction of batch) {
      const invoice = invoicesById.get(Number(transaction.reason_data?.invoice_id)) || null;

      if (invoice?.status === 'paid') {
        await this.applyPaidInvoice(transaction, invoice);
        continue;
      }

      await this.expireIfOverdue(transaction, invoice);
    }
  }

  async applyPaidInvoice(transaction, invoice) {
    await Transactions.applyPendingDepositById(transaction.id, {
      source: 'cryptobot',
      asset: invoice.asset || transaction.reason_data?.asset || null,
      status: 'completed',
      paid_at: invoice.paid_at || new Date().toISOString(),
      invoice_id: invoice.invoice_id,
      pay_url: invoice.pay_url || transaction.reason_data?.pay_url || null,
      payment_amount: Number(invoice.amount || transaction.reason_data?.payment_amount || 0),
    });

    Audit.log('cryptobot.invoice.paid', null, {
      transactionId: transaction.id,
      userId: transaction.user_id,
      invoiceId: invoice.invoice_id,
    });
  }

  async expireIfOverdue(transaction, invoice) {
    const isOverdue = Date.now() > Transactions.getDepositExpiresAt(transaction) + EXPIRY_GRACE_MS;

    if (invoice?.status !== 'expired' && !isOverdue) {
      return;
    }

    // An invoice that Crypto Bot still considers payable (created before
    // invoices had a deadline) is cancelled first. If that fails the request
    // stays pending, so a late payment is still credited.
    if (invoice && invoice.status === 'active') {
      try {
        await this.callApi('deleteInvoice', { invoice_id: invoice.invoice_id });
      } catch (error) {
        Audit.log('cryptobot.invoice.delete_failed', null, {
          transactionId: transaction.id,
          invoiceId: invoice.invoice_id,
          error: error.message || String(error),
        });
        return;
      }
    }

    const expired = await Transactions.expirePendingDepositById(transaction.id, {
      expired_reason: invoice ? `invoice_${invoice.status}` : 'invoice_not_found',
    });

    if (expired) {
      Audit.log('cryptobot.invoice.expired', null, {
        transactionId: transaction.id,
        userId: transaction.user_id,
        invoiceId: transaction.reason_data?.invoice_id || null,
        invoiceStatus: invoice?.status || null,
      });
    }
  }

  async callApi(method, payload) {
    const response = await this.getTransport().post(method, payload);
    const body = response.data;

    if (!body?.ok) {
      throw new Error(body?.error?.name || `Crypto Bot API method ${method} failed`);
    }

    return body.result;
  }

  getTransport() {
    if (!this.transport) {
      this.transport = axios.create({
        baseURL: Config.cryptoBot.apiBaseUrl,
        timeout: 30000,
        // Crypto Pay's IP allowlist takes IPv4 addresses only, so a request
        // that leaves over IPv6 is refused with IP_UNALLOWED.
        httpsAgent: new https.Agent({ family: 4, keepAlive: true }),
        headers: {
          'Crypto-Pay-API-Token': Config.cryptoBot.token,
        }
      });
    }

    return this.transport;
  }
}

function extractInvoiceItems(result) {
  if (Array.isArray(result)) {
    return result;
  }

  return Array.isArray(result?.items) ? result.items : [];
}

function ceilToCents(value) {
  // The epsilon keeps values that are already whole cents (for example 12.30
  // stored as 12.299999…) from being bumped up by a cent.
  return Math.ceil(Number(value) * 100 - 1e-9) / 100;
}

module.exports = new CryptoBotPaymentsService();
