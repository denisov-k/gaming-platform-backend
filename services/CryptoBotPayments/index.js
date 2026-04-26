const axios = require('axios');

const Config = require('../Config').data;
const Transactions = require('../../controllers/Transactions');
const Audit = require('../Audit');
const AppError = require('../HttpError');
const Pricing = require('../Pricing');

const POLL_INTERVAL_MS = 5000;
const SUPPORTED_ASSETS = new Set(['TON', 'USDT', 'TRX']);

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

    if (!SUPPORTED_ASSETS.has(normalizedAsset)) {
      throw AppError.badRequest('Unsupported Crypto Bot asset');
    }

    const quote = await Pricing.getQuote(balanceAmount);
    const amount = Number(quote.methods.cryptobot[normalizedAsset].amount);

    const payload = `cryptobot:${userId}:${normalizedAsset}:${Date.now()}`;

    const invoice = await this.callApi('createInvoice', {
      asset: normalizedAsset,
      amount: amount.toFixed(2),
      description: `Balance top-up with ${normalizedAsset}`,
      payload,
      allow_comments: false,
      allow_anonymous: false,
    });

    Audit.log('cryptobot.invoice.created', null, {
      userId,
      asset: normalizedAsset,
      amount,
      balanceAmount: quote.balanceAmount,
      invoiceId: invoice.invoice_id,
    });

    return Transactions.createCryptoBotDepositRequest(userId, quote.balanceAmount, amount, normalizedAsset, invoice);
  }

  async pollInvoices() {
    if (this.isPolling || !Config.cryptoBot.token) {
      return;
    }

    this.isPolling = true;
    Audit.log('cryptobot.listener.started', null);

    const loop = async () => {
      try {
        const pendingTransactions = await Transactions.getPendingCryptoBotDepositRequests();
        const invoiceIds = pendingTransactions
          .map((transaction) => Number(transaction.reason_data?.invoice_id))
          .filter((invoiceId) => Number.isInteger(invoiceId) && invoiceId > 0);

        if (invoiceIds.length > 0) {
          const invoices = await this.callApi('getInvoices', {
            invoice_ids: invoiceIds.join(',')
          });

          for (const invoice of invoices.items || []) {
            if (invoice.status !== 'paid') {
              continue;
            }

            const transaction = pendingTransactions.find((item) => Number(item.reason_data?.invoice_id) === Number(invoice.invoice_id));

            if (!transaction) {
              continue;
            }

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
        }
      } catch (error) {
        Audit.log('cryptobot.listener.failed', null, {
          error: error.message || String(error)
        });
      }

      setTimeout(loop, POLL_INTERVAL_MS);
    };

    void loop();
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
        headers: {
          'Crypto-Pay-API-Token': Config.cryptoBot.token,
        }
      });
    }

    return this.transport;
  }
}

module.exports = new CryptoBotPaymentsService();
