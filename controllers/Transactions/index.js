const {Op, Sequelize} = require("sequelize");
const Config = require('../../services/Config').data['ton'];
const DepositsConfig = require('../../services/Config').data['deposits'];
const WithdrawalsConfig = require('../../services/Config').data['withdrawals'];
const Storage = require("../../services/Storage");
const Transaction = Storage.db.transaction;
const User = Storage.db.user;
const Wallet = Storage.db.wallet;
const sequelize = Storage.db.sequelize;
const AppError = require("../../services/HttpError");
const Money = require("../../services/Money");
const Pricing = require("../../services/Pricing");
const Audit = require("../../services/Audit");

const { TonClient, internal } = require("@ton/ton");

const WITHDRAW_REASON = 'withdraw';
const WITHDRAW_REFUND_REASON = 'withdraw_refund';
const DEPOSIT_REASON = 'deposit';
const WALLET_DEPOSIT_REASON = 'deposit_wallet';
const CRYPTOBOT_DEPOSIT_REASON = 'deposit_cryptobot';
const WITHDRAW_STATUS_PENDING = 'pending';
const WITHDRAW_STATUS_COMPLETED = 'completed';
const WITHDRAW_STATUS_REJECTED = 'rejected';
// The payout is being sent, or was sent and its outcome is not recorded yet.
// Such a request is never sent again automatically: an admin resolves it.
const WITHDRAW_STATUS_PROCESSING = 'processing';
// How long to wait for the TON wallet to confirm a payout it has broadcast.
const TON_CONFIRM_TIMEOUT_MS = 90_000;
const DEPOSIT_STATUS_EXPIRED = 'expired';
const WITHDRAW_METHOD_TON = 'ton';
const WITHDRAW_METHOD_CRYPTOBOT = 'cryptobot';
const WITHDRAW_METHOD_GIFT = 'gift';
// Stars bought on Fragment for the player's @username (services/StarsTreasury).
const WITHDRAW_METHOD_STARS = 'stars';
const WITHDRAW_METHODS = [WITHDRAW_METHOD_TON, WITHDRAW_METHOD_CRYPTOBOT, WITHDRAW_METHOD_GIFT, WITHDRAW_METHOD_STARS];
const PENDING_DEPOSIT_REASONS = [WALLET_DEPOSIT_REASON, CRYPTOBOT_DEPOSIT_REASON];
// Rewards that sit in users.unclaimed_balance until the user collects them.
const UNCLAIMED_REASONS = ['rakeback', 'agency'];
// A bet in a game, and a deposit by gift (see applyWager).
const BET_REASON = 'purchase';
const GIFT_DEPOSIT_REASON = 'deposit_gift';
// What a game pays back: a win, and a bet returned (a cancelled round).
const WIN_REASON = 'win';
const BET_RETURN_REASON = 'return';
// The bonus on a first deposit, and the deposits that bring it (money, not
// gifts). Named apart from "deposit...": reports count deposits by reason.
const BONUS_REASON = 'bonus';
const BONUS_REVOKED_REASON = 'bonus_revoked';
const FIRST_DEPOSIT_BONUS = 'first_deposit';
const BONUS_DEPOSIT_REASONS = [DEPOSIT_REASON, WALLET_DEPOSIT_REASON, CRYPTOBOT_DEPOSIT_REASON, 'deposit_chain'];

const roundMoney = (value) => Math.round(Number(value) * 100) / 100;

function BonusConfig() {
  return require('../../services/Config').data.firstDepositBonus || {};
}

function WageringConfig() {
  return require('../../services/Config').data.wagering || {};
}

function GiftMarketConfig() {
  return require('../../services/Config').data.giftMarket;
}

// Loaded on first use: GiftStock depends on services that depend on this file.
function GiftStock() {
  return require('../../services/GiftStock');
}

function GiftMarket() {
  return require('../../services/GiftMarket');
}

function StarsTreasury() {
  return require('../../services/StarsTreasury');
}

function starsWithdrawConfig() {
  return require('../../services/Config').data.withdrawals.stars;
}

// What `stars` cost the player, in balance units (rounded up to a cent).
function starsWithdrawPrice(stars) {
  const unitUsd = Number(require('../../services/Config').data.pricing.balanceUnitUsdRate || 1);
  return Math.ceil(((stars * starsWithdrawConfig().usdPerStar) / unitUsd) * 100 - 1e-9) / 100;
}

// Whether Stars can be bought for players now: switched on, and the Stars
// purchase itself has no blocker.
async function starsWithdrawAvailable() {
  if (!starsWithdrawConfig().enabled) return false;
  return !(await StarsTreasury().blocker().catch(() => 'unavailable'));
}

// Tells the player about a decided withdrawal (services/Notifier). Never
// fails the request: a message is not worth an error.
function notifyWithdraw(request, key) {
  const data = request.reason_data || {};
  const gift = data.method === WITHDRAW_METHOD_GIFT ? (data.payout_gift_name || data.gift_name || null) : null;
  const stars = data.method === WITHDRAW_METHOD_STARS ? Number(data.stars) || null : null;
  require('../../services/Notifier')
    .send(request.user_id, key, { amount: request.amount, gift, stars, prize: Boolean(data.prize) }, { button: 'wallet', path: '/wallet' })
    .catch(() => undefined);
}

// What a withdrawal request records about a market gift (GiftMarket quote).
function marketGiftReasonData(quote) {
  return {
    gift_source: 'market',
    market_gift_id: quote.giftId,
    gift_name: quote.model ? `${quote.title} · ${quote.model}` : quote.title,
    market_model: quote.model,
    market_model_document_id: quote.modelDocumentId,
    gift_emoji: '\u{1F381}',
    market_floor_stars: quote.floorStars,
    market_max_stars: quote.maxStars,
  };
}

class TransactionsController {

  async execute(id, moderatorId = null) {
    const transactionId = Number(id);

    if (!Number.isInteger(transactionId) || transactionId <= 0) {
      throw AppError.badRequest('Transaction ID is invalid');
    }

    const transaction = await Transaction.findOne({
      where: {
        id: transactionId
      }
    })

    if (!transaction) {
      throw AppError.notFound('Transaction not found');
    }

    if (transaction.reason === WITHDRAW_REASON) {
      return this.approveWithdraw(transactionId, moderatorId);
    }

    return sequelize.transaction(async (dbTransaction) => {
      const lockedTransaction = await this.lockTransactionWithUser(transactionId, dbTransaction);

      if (lockedTransaction.executed_at) {
        throw AppError.conflict('Transaction has already been executed');
      }

      const reasonDataPatch = PENDING_DEPOSIT_REASONS.includes(lockedTransaction.reason)
        ? {
          status: WITHDRAW_STATUS_COMPLETED,
          approved_at: new Date().toISOString(),
          approved_by: moderatorId,
        }
        : null;

      return this.executeLedgerEntry(lockedTransaction, dbTransaction, reasonDataPatch);
    });
  }

  // Approving a withdrawal sends real money, so it goes in three steps, each
  // committed on its own:
  //   1. the request is marked "processing" - a second approval is refused
  //      from this moment;
  //   2. the payout is sent (outside any database transaction);
  //   3. the request is marked completed.
  // If step 2 fails before anything could have left, the request returns to
  // "pending" and can be approved again. If it may have left (a timeout, a
  // lost connection once the transfer was handed over), or step 3 fails, it
  // stays "processing" until an admin resolves it.
  async approveWithdraw(transactionId, moderatorId = null) {
    const claimed = await sequelize.transaction(async (dbTransaction) => {
      const request = await this.lockWithdrawRequest(transactionId, dbTransaction);
      const status = getWithdrawStatus(request);

      if (status === WITHDRAW_STATUS_REJECTED) {
        throw AppError.conflict('Withdraw request has already been rejected');
      }

      if (status === WITHDRAW_STATUS_COMPLETED) {
        throw AppError.conflict('Withdraw request has already been completed');
      }

      if (status === WITHDRAW_STATUS_PROCESSING) {
        throw AppError.conflict(
          'The payout is being sent or its outcome is unknown. Check it and resolve the request.',
          [{ path: 'code', message: 'payout_processing' }]
        );
      }

      request.reason_data = {
        ...request.reason_data,
        status: WITHDRAW_STATUS_PROCESSING,
        payout_started_at: new Date().toISOString(),
        payout_attempts: Number(request.reason_data?.payout_attempts || 0) + 1,
        payout_error: null,
        payout_uncertain: false,
        approved_by: moderatorId,
      };
      request.changed('reason_data', true);
      await request.save({ transaction: dbTransaction });

      return request;
    });

    let payoutData;

    try {
      payoutData = await this.sendWithdrawPayout(claimed);
    } catch (error) {
      const message = error.message || String(error);

      if (error.payoutMayHaveBeenSent) {
        Audit.log('withdraw.payout.uncertain', null, { transactionId, moderatorId, error: message });
        await this.patchProcessingWithdraw(transactionId, { payout_error: message, payout_uncertain: true });

        throw AppError.conflict(
          'The payout may have been sent. Check it and resolve the request; it will not be sent again automatically.',
          [{ path: 'code', message: 'payout_uncertain' }]
        );
      }

      // Nothing left: the request can be approved again or rejected.
      await this.patchProcessingWithdraw(transactionId, {
        status: WITHDRAW_STATUS_PENDING,
        payout_error: message,
      });

      throw error;
    }

    try {
      return await sequelize.transaction(async (dbTransaction) => {
        const request = await this.lockWithdrawRequest(transactionId, dbTransaction);

        request.reason_data = {
          ...request.reason_data,
          status: WITHDRAW_STATUS_COMPLETED,
          approved_at: new Date().toISOString(),
          approved_by: moderatorId,
          payout_error: null,
          payout_uncertain: false,
          ...payoutData,
        };
        request.changed('reason_data', true);
        await request.save({ transaction: dbTransaction });

        const balanceState = await this.getBalanceState(request.user_id, dbTransaction);
        dbTransaction.afterCommit(() => notifyWithdraw(request, 'withdraw_done'));

        return {
          transaction: serializeTransaction(request),
          ...balanceState
        };
      });
    } catch (error) {
      // The money has left; the request stays "processing" so that it can
      // only be marked as sent, never sent again.
      Audit.log('withdraw.payout.status_write_failed', null, {
        transactionId,
        moderatorId,
        payout: payoutData,
        error: error.message || String(error),
      });

      throw AppError.conflict(
        'The payout was sent, but the request could not be updated. Resolve it as sent.',
        [{ path: 'code', message: 'payout_sent_unrecorded' }]
      );
    }
  }

  async lockWithdrawRequest(transactionId, dbTransaction) {
    const request = await Transaction.findOne({
      where: {
        id: transactionId
      },
      transaction: dbTransaction,
      lock: dbTransaction.LOCK.UPDATE
    });

    if (!request) {
      throw AppError.notFound('Transaction not found');
    }

    if (request.reason !== WITHDRAW_REASON) {
      throw AppError.conflict('Not a withdraw request');
    }

    return request;
  }

  // Updates a request that is still "processing". A failed write leaves it
  // "processing", which is the safe side.
  async patchProcessingWithdraw(transactionId, patch) {
    try {
      await sequelize.transaction(async (dbTransaction) => {
        const request = await this.lockWithdrawRequest(transactionId, dbTransaction);

        if (getWithdrawStatus(request) !== WITHDRAW_STATUS_PROCESSING) {
          return;
        }

        request.reason_data = { ...request.reason_data, ...patch };
        request.changed('reason_data', true);
        await request.save({ transaction: dbTransaction });
      });
    } catch (error) {
      Audit.log('withdraw.payout.patch_failed', null, {
        transactionId,
        patch,
        error: error.message || String(error),
      });
    }
  }

  // What is known about a payout. TON payouts carry the request number in
  // their comment and are looked up on chain; for the other methods `found`
  // is null and the admin checks by hand (the Crypto Bot app, the gift in
  // the player's profile).
  async checkWithdrawPayout(id) {
    const request = await this.findWithdrawRequest(id);
    const method = request.reason_data?.method || WITHDRAW_METHOD_TON;
    const result = {
      id: request.id,
      status: getWithdrawStatus(request),
      method,
      payout_error: request.reason_data?.payout_error || null,
      payout_uncertain: Boolean(request.reason_data?.payout_uncertain),
      found: null,
      payout: null,
    };

    if (method === WITHDRAW_METHOD_TON) {
      const payout = await this.findTonPayout(request.id);
      result.found = Boolean(payout);
      result.payout = payout;
    }

    return result;
  }

  async findWithdrawRequest(id) {
    const transactionId = Number(id);
    const request = Number.isInteger(transactionId) && transactionId > 0
      ? await Transaction.findOne({ where: { id: transactionId } })
      : null;

    if (!request || request.reason !== WITHDRAW_REASON) {
      throw AppError.notFound('Withdraw request not found');
    }

    return request;
  }

  async findTonPayout(transactionId) {
    const treasuryAddress = await this.getTreasuryAddress();

    try {
      return await require('../Wallet').findOutgoingByComment(treasuryAddress, buildTonPayoutComment(transactionId));
    } catch (error) {
      throw AppError.serviceUnavailable(`The TON payout cannot be checked right now: ${error.message || error}`);
    }
  }

  // For a "processing" request. outcome 'sent': the payout reached the
  // player, record it as completed. 'not_sent': nothing left, the request
  // returns to "pending" (then approve or reject it as usual). A TON payout
  // found on chain cannot be marked 'not_sent'.
  async resolveWithdraw(id, outcome, moderatorId = null) {
    if (!['sent', 'not_sent'].includes(outcome)) {
      throw AppError.badRequest('Outcome must be "sent" or "not_sent"');
    }

    const request = await this.findWithdrawRequest(id);
    const method = request.reason_data?.method || WITHDRAW_METHOD_TON;

    if (getWithdrawStatus(request) !== WITHDRAW_STATUS_PROCESSING) {
      throw AppError.conflict('Only a request with an unknown payout outcome can be resolved');
    }

    let tonPayout = null;

    if (method === WITHDRAW_METHOD_TON) {
      tonPayout = await this.findTonPayout(request.id);

      if (outcome === 'not_sent' && tonPayout) {
        throw AppError.conflict(
          'This payout is on chain: it was sent.',
          [{ path: 'code', message: 'payout_found' }]
        );
      }
    }

    return sequelize.transaction(async (dbTransaction) => {
      const locked = await this.lockWithdrawRequest(request.id, dbTransaction);

      if (getWithdrawStatus(locked) !== WITHDRAW_STATUS_PROCESSING) {
        throw AppError.conflict('Only a request with an unknown payout outcome can be resolved');
      }

      const now = new Date().toISOString();
      locked.reason_data = {
        ...locked.reason_data,
        ...(outcome === 'sent'
          ? {
            status: WITHDRAW_STATUS_COMPLETED,
            approved_at: locked.reason_data?.approved_at || now,
            ...(tonPayout ? { payout_tx_hash: tonPayout.hash } : {}),
          }
          : { status: WITHDRAW_STATUS_PENDING }),
        payout_uncertain: false,
        resolved_outcome: outcome,
        resolved_at: now,
        resolved_by: moderatorId,
      };
      locked.changed('reason_data', true);
      await locked.save({ transaction: dbTransaction });

      Audit.log('withdraw.payout.resolved', null, { transactionId: locked.id, moderatorId, outcome });

      return { transaction: serializeTransaction(locked) };
    });
  }

  async reject(id, moderatorId = null) {
    const transactionId = Number(id);

    if (!Number.isInteger(transactionId) || transactionId <= 0) {
      throw AppError.badRequest('Transaction ID is invalid');
    }

    return sequelize.transaction(async (dbTransaction) => {
      const transaction = await this.lockTransactionWithUser(transactionId, dbTransaction);

      if (transaction.reason !== WITHDRAW_REASON) {
        throw AppError.conflict('Only withdraw requests can be rejected');
      }

      const withdrawStatus = getWithdrawStatus(transaction);

      if (withdrawStatus === WITHDRAW_STATUS_REJECTED) {
        throw AppError.conflict('Withdraw request has already been rejected');
      }

      if (withdrawStatus === WITHDRAW_STATUS_COMPLETED) {
        throw AppError.conflict('Withdraw request has already been completed');
      }

      // A refund on top of a payout that may have left would pay twice.
      if (withdrawStatus === WITHDRAW_STATUS_PROCESSING) {
        throw AppError.conflict(
          'The payout is being sent or its outcome is unknown. Resolve it before rejecting.',
          [{ path: 'code', message: 'payout_processing' }]
        );
      }

      transaction.reason_data = {
        ...transaction.reason_data,
        status: WITHDRAW_STATUS_REJECTED,
        rejected_at: new Date().toISOString(),
        rejected_by: moderatorId,
      };

      await transaction.save({ transaction: dbTransaction });
      dbTransaction.afterCommit(() => notifyWithdraw(transaction, 'withdraw_rejected'));

      // A prize was never the player's money: nothing to return.
      if (transaction.reason_data?.prize) {
        const balanceState = await this.getBalanceState(transaction.user_id, dbTransaction);
        return {
          request: serializeTransaction(transaction),
          refund: null,
          ...balanceState,
        };
      }

      const refund = await this.increase(
        transaction.user_id,
        transaction.amount,
        WITHDRAW_REFUND_REASON,
        {
          request_id: transaction.id,
          payout_address: transaction.reason_data?.payout_address || null,
          status: WITHDRAW_STATUS_COMPLETED,
          refunded_at: new Date().toISOString(),
          refunded_by: moderatorId,
        },
        true,
        dbTransaction
      );

      if (transaction.reason_data?.gift_source === 'stock' && transaction.reason_data?.stock_gift_id) {
        // The reserved collectible goes back on offer.
        await GiftStock().release(transaction.reason_data.stock_gift_id, dbTransaction);
      }

      return {
        request: serializeTransaction(transaction),
        refund: serializeTransaction(refund.transaction),
        balance: refund.balance,
        unclaimed_balance: refund.unclaimed_balance
      };
    });
  }

  // TON is paid only to the wallet linked to the account (POST
  // /transactions/wallet/connect, done by the app when a wallet is
  // connected), never to an address typed into a request.
  async getLinkedPayoutAddress(userId, requestedAddress) {
    const wallet = await Wallet.findOne({ where: { user_id: userId } });

    if (!wallet) {
      throw AppError.conflict('Connect a TON wallet first', [{ path: 'code', message: 'wallet_required' }]);
    }

    if (requestedAddress && !isSameTonAddress(requestedAddress, wallet.address)) {
      throw AppError.conflict('TON can only be withdrawn to the connected wallet', [{ path: 'code', message: 'wallet_mismatch' }]);
    }

    return wallet.address;
  }

  async connectWallet(userId, payload) {
    const address = parsePayoutAddress(payload?.address);
    const chain = Number(payload?.chain);
    const publicKey = String(payload?.publicKey || '').trim();
    const walletStateInit = String(payload?.walletStateInit || '').trim();

    if (!Number.isInteger(chain)) {
      throw AppError.badRequest('Wallet chain is invalid');
    }

    if (!publicKey) {
      throw AppError.badRequest('Wallet public key is required');
    }

    if (!walletStateInit) {
      throw AppError.badRequest('Wallet state init is required');
    }

    const existingWallet = await Wallet.findOne({
      where: {
        user_id: userId
      }
    });

    // One wallet, one account: a wallet already linked elsewhere is refused
    // (a shared wallet is a sign of several accounts of one person).
    const takenBy = await Wallet.findOne({ where: { address } });
    if (takenBy && takenBy.user_id !== userId) {
      throw AppError.conflict('This wallet is linked to another account', [{ path: 'code', message: 'wallet_taken' }]);
    }

    if (existingWallet) {
      existingWallet.address = address;
      existingWallet.chain = chain;
      existingWallet.publicKey = publicKey;
      existingWallet.walletStateInit = walletStateInit;
      await existingWallet.save();
      return existingWallet;
    }

    return Wallet.create({
      user_id: userId,
      address,
      chain,
      publicKey,
      walletStateInit
    });
  }

  async createWalletDepositRequest(userId, balanceAmount) {
    const wallet = await Wallet.findOne({
      where: {
        user_id: userId
      }
    });

    if (!wallet) {
      throw AppError.conflict('Connect a TON wallet before using wallet top-up');
    }

    const quote = await Pricing.getCryptoQuote(balanceAmount);
    const normalizedBalanceAmount = parseAmount(quote.balanceAmount);
    const walletPaymentAmount = Money.roundAmount(quote.methods.wallet.amount);

    const treasuryAddress = await this.getTreasuryAddress();
    const memo = buildWalletDepositMemo(userId);
    const expiresAt = buildDepositExpiry(WALLET_DEPOSIT_REASON);

    const transaction = await Transaction.create({
      user_id: userId,
      amount: normalizedBalanceAmount,
      type: 'increase',
      reason: WALLET_DEPOSIT_REASON,
      reason_data: {
        status: WITHDRAW_STATUS_PENDING,
        source: 'wallet',
        wallet_address: wallet.address,
        memo,
        treasury_address: treasuryAddress,
        payment_amount: walletPaymentAmount,
        payment_currency: 'TON',
        requested_at: new Date().toISOString(),
        expires_at: expiresAt,
      },
      executed_at: null
    });

    return {
      transaction: serializeTransaction(transaction),
      balanceAmount: normalizedBalanceAmount,
      paymentAmount: walletPaymentAmount,
      paymentCurrency: 'TON',
      treasuryAddress,
      memo,
      expiresAt,
    };
  }

  async createCryptoBotDepositRequest(userId, balanceAmount, amount, asset, invoice, expiresAt = null) {
    const normalizedBalanceAmount = parseAmount(balanceAmount);
    const normalizedAsset = String(asset || '').trim().toUpperCase();
    const paymentAmount = Money.roundAmount(amount);

    if (!normalizedAsset) {
      throw AppError.badRequest('Asset is required');
    }

    const transaction = await Transaction.create({
      user_id: userId,
      amount: normalizedBalanceAmount,
      type: 'increase',
      reason: CRYPTOBOT_DEPOSIT_REASON,
      reason_data: {
        status: WITHDRAW_STATUS_PENDING,
        source: 'cryptobot',
        asset: normalizedAsset,
        payment_amount: paymentAmount,
        payment_currency: normalizedAsset,
        invoice_id: invoice.invoice_id,
        pay_url: invoice.pay_url || null,
        mini_app_invoice_url: invoice.mini_app_invoice_url || null,
        web_app_invoice_url: invoice.web_app_invoice_url || null,
        requested_at: new Date().toISOString(),
        expires_at: expiresAt || buildDepositExpiry(CRYPTOBOT_DEPOSIT_REASON),
      },
      executed_at: null
    });

    return {
      transaction: serializeTransaction(transaction),
      balanceAmount: normalizedBalanceAmount,
      paymentAmount,
      paymentCurrency: normalizedAsset,
      invoice,
    };
  }

  async applyPendingDepositById(transactionId, reasonDataPatch = {}) {
    return sequelize.transaction(async (dbTransaction) => {
      const transaction = await this.lockTransactionWithUser(transactionId, dbTransaction);

      if (!PENDING_DEPOSIT_REASONS.includes(transaction.reason)) {
        throw AppError.conflict('Transaction is not a pending deposit request');
      }

      if (transaction.executed_at) {
        return {
          transaction: serializeTransaction(transaction),
          ...(await this.getBalanceState(transaction.user_id, dbTransaction))
        };
      }

      const balanceState = await this.executeLedgerEntry(transaction, dbTransaction, {
        ...reasonDataPatch,
        status: WITHDRAW_STATUS_COMPLETED,
      });

      return {
        transaction: serializeTransaction(transaction),
        ...balanceState
      };
    });
  }

  // Marks a single unpaid deposit request as expired. Returns false when the
  // request has already been paid or is not a deposit request.
  async expirePendingDepositById(transactionId, reasonDataPatch = {}) {
    return sequelize.transaction(async (dbTransaction) => {
      const transaction = await Transaction.findOne({
        where: {
          id: transactionId
        },
        transaction: dbTransaction,
        lock: dbTransaction.LOCK.UPDATE
      });

      if (!transaction || transaction.executed_at || !PENDING_DEPOSIT_REASONS.includes(transaction.reason)) {
        return false;
      }

      transaction.reason_data = {
        ...transaction.reason_data,
        ...reasonDataPatch,
        status: DEPOSIT_STATUS_EXPIRED,
        expired_at: new Date().toISOString(),
      };
      await transaction.save({ transaction: dbTransaction });

      return true;
    });
  }

  // Bulk-expires unpaid deposit requests of one kind created before the cutoff.
  async expireStalePendingDeposits(reason, createdBefore) {
    if (!PENDING_DEPOSIT_REASONS.includes(reason)) {
      throw new Error(`Unsupported deposit reason: ${reason}`);
    }

    const [, result] = await sequelize.query(
      `UPDATE "transactions"
         SET "reason_data" = "reason_data" || CAST(:patch AS jsonb), "updatedAt" = NOW()
       WHERE "reason" = :reason
         AND "executed_at" IS NULL
         AND COALESCE("reason_data"->>'status', 'pending') = 'pending'
         AND "createdAt" < :createdBefore;`,
      {
        replacements: {
          reason,
          createdBefore,
          patch: JSON.stringify({
            status: DEPOSIT_STATUS_EXPIRED,
            expired_at: new Date().toISOString(),
          }),
        }
      }
    );

    return Number(result?.rowCount || 0);
  }

  // Looked up by the wallet listener for every incoming payment. Expired
  // requests are returned too: the listener decides by the payment time.
  async findWalletDepositByMemo(memo) {
    return Transaction.findOne({
      where: {
        reason: WALLET_DEPOSIT_REASON,
        [Op.and]: [
          Sequelize.where(Sequelize.literal(`("reason_data"->>'memo')`), String(memo))
        ]
      }
    });
  }

  async findTelegramDepositByChargeId(chargeId, t) {
    return Transaction.findOne({
      where: {
        reason: DEPOSIT_REASON,
        [Op.and]: [
          Sequelize.where(Sequelize.literal(`("reason_data"->>'telegram_payment_charge_id')`), String(chargeId))
        ]
      },
      transaction: t
    });
  }

  async getPendingCryptoBotDepositRequests() {
    return Transaction.findAll({
      where: {
        reason: CRYPTOBOT_DEPOSIT_REASON,
        executed_at: {
          [Op.is]: null
        },
        [Op.and]: [
          Sequelize.literal(`COALESCE("reason_data"->>'status', 'pending') <> '${DEPOSIT_STATUS_EXPIRED}'`)
        ]
      },
      order: [['id', 'ASC']]
    });
  }

  getDepositExpiresAt(transaction) {
    const explicit = Date.parse(transaction.reason_data?.expires_at || '');

    if (Number.isFinite(explicit)) {
      return explicit;
    }

    // Requests created before expiry existed: count the TTL from creation.
    return new Date(transaction.createdAt).getTime() + getDepositTtlMs(transaction.reason);
  }

  getDepositTtlMs(reason) {
    return getDepositTtlMs(reason);
  }

  // The treasury of the configured wallet version (services/TonTreasury).
  async getTreasuryAddress() {
    return require('../../services/TonTreasury').address();
  }

  // request: { method: 'ton' | 'cryptobot' | 'gift' | 'stars', value, address, giftId, stars }
  async withdrawRequest(userId, request = {}) {
    const method = request.method || WITHDRAW_METHOD_TON;

    if (!WITHDRAW_METHODS.includes(method)) {
      throw AppError.badRequest('Withdrawal method is not supported');
    }

    const reasonData = {
      method,
      status: WITHDRAW_STATUS_PENDING,
      requested_at: new Date().toISOString(),
    };
    let normalizedValue;
    let stockGiftId = null;

    if (method === WITHDRAW_METHOD_TON) {
      normalizedValue = parseWithdrawAmount(request.value, WithdrawalsConfig.minTon);
      reasonData.payout_address = await this.getLinkedPayoutAddress(userId, request.address);
    } else if (method === WITHDRAW_METHOD_CRYPTOBOT) {
      if (!require('../../services/CryptoBotPayments').isConfigured()) {
        throw AppError.conflict('Crypto Bot withdrawals are not available');
      }

      normalizedValue = parseWithdrawAmount(request.value, WithdrawalsConfig.minCryptoBot);
      reasonData.payout_asset = WithdrawalsConfig.cryptoBotAsset;
    } else if (method === WITHDRAW_METHOD_STARS) {
      const { min, max } = starsWithdrawConfig();
      const stars = Number(request.stars);

      if (!Number.isInteger(stars) || stars < min || stars > max) {
        throw AppError.badRequest(`Stars: a whole number from ${min} to ${max}`, [{ path: 'code', message: 'stars_amount' }]);
      }

      if (!(await starsWithdrawAvailable())) {
        throw AppError.conflict('Stars withdrawals are not available right now');
      }

      // The price is fixed now; the Stars are bought on approval.
      normalizedValue = starsWithdrawPrice(stars);
      reasonData.stars = stars;
      reasonData.stars_usd_per_star = starsWithdrawConfig().usdPerStar;
    } else if (GiftMarket().isMarketGiftId(request.giftId)) {
      // A gift of a collection on Telegram's market: priced now, from the
      // cheapest listing; delivered on approval from deposits or a purchase.
      const quote = await GiftMarket().quoteWithdrawal(request.giftId);
      normalizedValue = parseAmount(quote.price);
      Object.assign(reasonData, marketGiftReasonData(quote));
    } else if (GiftStock().isStockGiftId(request.giftId)) {
      // A collectible from the platform's own stock. Its price and
      // availability are read under a row lock inside the transaction below.
      stockGiftId = GiftStock().parseStockGiftId(request.giftId);
      reasonData.gift_source = 'stock';
      reasonData.stock_gift_id = stockGiftId;
    } else {
      // The price comes from Telegram's gift list, never from the client.
      const gift = await require('../../services/TelegramPayments').getGiftById(request.giftId);

      if (!gift) {
        throw AppError.notFound('This gift is no longer available');
      }

      normalizedValue = parseAmount(gift.price);
      reasonData.gift_source = 'store';
      reasonData.gift_id = gift.id;
      reasonData.gift_emoji = gift.emoji;
      reasonData.gift_star_count = gift.starCount;
    }

    return sequelize.transaction(async (transaction) => {
      const user = await User.findOne({
        where: {
          id: userId
        },
        transaction,
        lock: transaction.LOCK.UPDATE
      })

      if (!user) {
        throw AppError.notFound('User not found');
      }

      if (method !== WITHDRAW_METHOD_TON) {
        // Both are delivered to the player's Telegram account.
        if (!user.telegram_id) {
          throw AppError.conflict('A Telegram account is required for this withdrawal method');
        }

        reasonData.telegram_user_id = Number(user.telegram_id);
      }

      if (method === WITHDRAW_METHOD_STARS) {
        // Fragment delivers Stars to a @username only.
        if (!user.telegram_username) {
          throw AppError.conflict('Stars are sent to a Telegram @username: set one in Telegram and open the app again', [{ path: 'code', message: 'username_required' }]);
        }

        reasonData.stars_username = user.telegram_username;
      }

      let stockGift = null;

      if (stockGiftId !== null) {
        // Row lock: two players cannot take the same gift.
        stockGift = await GiftStock().lockAvailable(stockGiftId, transaction);
        // Manual price, or the market price at the moment of the request.
        normalizedValue = parseAmount(GiftStock().effectivePrice(stockGift));
        reasonData.gift_name = stockGift.name;
        reasonData.gift_price_source = stockGift.price > 0 ? 'manual' : 'market';
        reasonData.gift_market_price_ton = stockGift.price > 0 ? null : stockGift.market_price_ton;
        reasonData.owned_gift_id = stockGift.owned_gift_id;
      }

      if (user.balance < normalizedValue) {
        throw AppError.conflict('The balance is insufficient');
      }

      // What came in as a gift or as a bonus has to be bet before it can leave.
      const wagerRemaining = Number(user.wager_remaining || 0);
      if (wagerRemaining > 0 && normalizedValue > user.balance - wagerRemaining) {
        throw AppError.conflict(
          `Bet ${wagerRemaining.toFixed(2)} more before withdrawing this amount`,
          [{ path: 'code', message: 'wager_required' }, { path: 'wager_remaining', message: wagerRemaining.toFixed(2) }]
        );
      }

      // Stars deposits can be refunded by Apple / Google for a while: until
      // then they stay on the balance for bets but cannot leave.
      const starsHold = await this.getStarsHold(user.id, transaction);
      if (starsHold.amount > 0 && normalizedValue > user.balance - wagerRemaining - starsHold.amount) {
        throw AppError.conflict(
          `${starsHold.amount.toFixed(2)} deposited in Stars can be withdrawn from ${starsHold.until.toISOString().slice(0, 10)}`,
          [
            { path: 'code', message: 'stars_hold' },
            { path: 'stars_hold', message: starsHold.amount.toFixed(2) },
            { path: 'stars_hold_until', message: starsHold.until.toISOString() },
          ]
        );
      }

      const result = await this.decrease(
        user.id,
        normalizedValue,
        WITHDRAW_REASON,
        reasonData,
        true,
        transaction
      );

      if (stockGift) {
        await GiftStock().markReserved(stockGift, result.transaction.id, transaction);
      }

      return {
        ...result,
        transaction: serializeTransaction(result.transaction)
      };
    });
  }

  // A prize (the weekly draw, services/Raffle): a gift withdrawal request in
  // the winner's name, paid by the platform. The prize value is credited and
  // taken back in one go, so the balance does not change; the request goes
  // to the moderators' queue like any gift withdrawal, and its rejection
  // returns nothing (see reject).
  async createPrizeRequest(userId, quote, prize, dbTransaction) {
    const user = await User.findOne({ where: { id: userId }, transaction: dbTransaction, lock: dbTransaction.LOCK.UPDATE });

    if (!user?.telegram_id) {
      throw AppError.conflict('The winner has no Telegram account');
    }

    const amount = parseAmount(quote.price);
    await this.increase(user.id, amount, 'prize', prize, true, dbTransaction);

    const result = await this.decrease(user.id, amount, WITHDRAW_REASON, {
      method: WITHDRAW_METHOD_GIFT,
      status: WITHDRAW_STATUS_PENDING,
      requested_at: new Date().toISOString(),
      telegram_user_id: Number(user.telegram_id),
      ...marketGiftReasonData(quote),
      prize: true,
      ...prize,
    }, true, dbTransaction);

    return result.transaction;
  }

  // Pays an approved withdrawal by its method and returns the payout details
  // to store on the request. The request itself is held in balance units; for
  // crypto the amount is fixed here, at the rate of the moment of approval.
  async sendWithdrawPayout(transaction) {
    const method = transaction.reason_data?.method || WITHDRAW_METHOD_TON;

    if (method === WITHDRAW_METHOD_GIFT && transaction.reason_data?.gift_source === 'market') {
      return GiftMarket().payWithdrawal(transaction);
    }

    if (method === WITHDRAW_METHOD_GIFT && transaction.reason_data?.gift_source === 'stock') {
      const stockGiftId = transaction.reason_data?.stock_gift_id;
      const telegramUserId = transaction.reason_data?.telegram_user_id;

      if (!stockGiftId || !telegramUserId) {
        throw AppError.badRequest('Withdraw request gift details are missing');
      }

      const stockGift = await GiftStock().transferReserved(stockGiftId, transaction.id, telegramUserId);

      return {
        payout_currency: 'GIFT',
        payout_gift_name: stockGift.name,
        payout_transfer_star_count: stockGift.transfer_star_count || 0,
      };
    }

    if (method === WITHDRAW_METHOD_GIFT) {
      const giftId = transaction.reason_data?.gift_id;
      const telegramUserId = transaction.reason_data?.telegram_user_id;

      if (!giftId || !telegramUserId) {
        throw AppError.badRequest('Withdraw request gift details are missing');
      }

      await require('../../services/TelegramPayments').sendGift(telegramUserId, giftId);

      return {
        payout_currency: 'GIFT',
        payout_gift_id: giftId,
        payout_star_count: transaction.reason_data?.gift_star_count || null,
      };
    }

    if (method === WITHDRAW_METHOD_STARS) {
      return this.sendStarsPayout(transaction);
    }

    if (method === WITHDRAW_METHOD_CRYPTOBOT) {
      const telegramUserId = transaction.reason_data?.telegram_user_id;

      if (!telegramUserId) {
        throw AppError.badRequest('Withdraw request Telegram account is missing');
      }

      const asset = transaction.reason_data?.payout_asset || WithdrawalsConfig.cryptoBotAsset;
      const payout = await Pricing.getPayoutQuote(transaction.amount, asset);
      const transfer = await require('../../services/CryptoBotPayments').transferToUser({
        telegramUserId,
        asset: payout.currency,
        amount: payout.amount,
        spendId: `withdraw-${transaction.id}`,
      });

      return {
        ...buildPayoutQuoteData(payout),
        payout_transfer_id: transfer?.transfer_id || null,
      };
    }

    const payout = await Pricing.getPayoutQuote(transaction.amount, 'TON');
    await this.withdraw(transaction, payout.amount);

    return {
      ...buildPayoutQuoteData(payout),
      payout_comment: buildTonPayoutComment(transaction.id),
    };
  }

  // What of the balance came in as Stars recently enough to be refunded by
  // the store: { amount, until } - deposits in Stars of the last
  // DEPOSIT_STARS_HOLD_DAYS days that were not refunded, never more than the
  // balance; `until` is when the last of them is released.
  async getStarsHold(userId, t = null) {
    const days = Number(DepositsConfig.starsHoldDays || 0);
    if (!(days > 0)) return { amount: 0, until: null };

    const since = new Date(Date.now() - days * 86_400_000);
    const deposits = await Transaction.findAll({
      where: {
        user_id: userId,
        reason: DEPOSIT_REASON,
        type: 'increase',
        executed_at: { [Op.ne]: null },
        createdAt: { [Op.gte]: since },
        [Op.and]: [
          Sequelize.literal(`"reason_data"->>'source' = 'telegram_invoice'`),
          Sequelize.literal(`("reason_data"->>'refunded_at') IS NULL`),
        ],
      },
      attributes: ['amount', 'createdAt'],
      transaction: t,
    });

    if (!deposits.length) return { amount: 0, until: null };

    const user = await User.findOne({ where: { id: userId }, attributes: ['balance'], transaction: t });
    const total = deposits.reduce((sum, row) => sum + Number(row.amount), 0);
    const amount = Math.max(Math.min(total, Number(user?.balance || 0)), 0);
    const last = Math.max(...deposits.map((row) => new Date(row.createdAt).getTime()));

    return { amount: Math.round(amount * 100) / 100, until: new Date(last + days * 86_400_000) };
  }

  // A Telegram Stars payment refunded (by the store or by us): what it
  // credited is taken back, even below zero (bets and withdrawals then stop
  // until the balance is positive). Once per payment.
  async applyStarsRefund({ chargeId, stars }) {
    return sequelize.transaction(async (dbTransaction) => {
      const deposit = await Transaction.findOne({
        where: {
          reason: DEPOSIT_REASON,
          [Op.and]: [Sequelize.where(Sequelize.literal(`("reason_data"->>'telegram_payment_charge_id')`), String(chargeId))],
        },
        transaction: dbTransaction,
        lock: dbTransaction.LOCK.UPDATE,
      });

      if (!deposit) return { status: 'not_found' };
      if (deposit.reason_data?.refunded_at) return { status: 'duplicate', userId: deposit.user_id };

      deposit.reason_data = { ...deposit.reason_data, refunded_at: new Date().toISOString(), refunded_stars: stars ?? null };
      deposit.changed('reason_data', true);
      await deposit.save({ transaction: dbTransaction });

      const result = await this.decrease(deposit.user_id, deposit.amount, 'deposit_refund', {
        source: 'telegram_refund',
        deposit_id: deposit.id,
        telegram_payment_charge_id: String(chargeId),
        refunded_stars: stars ?? null,
      }, true, dbTransaction);

      // The bonus that came with this deposit goes with it.
      if (await this.revokeFirstDepositBonus(deposit, dbTransaction)) {
        const state = await this.getBalanceState(deposit.user_id, dbTransaction);
        return { status: 'applied', userId: deposit.user_id, amount: Number(deposit.amount), balance: state.balance };
      }

      return { status: 'applied', userId: deposit.user_id, amount: Number(deposit.amount), balance: result.balance };
    });
  }

  // A Stars withdrawal: priced and paid through services/StarsTreasury for
  // the player's current @username. A refusal before payment leaves nothing
  // sent (the request can be approved again); a payment whose outcome is
  // unclear is marked so that it is never paid twice.
  async sendStarsPayout(transaction) {
    const data = transaction.reason_data || {};
    const stars = Number(data.stars);
    const user = await User.findOne({ where: { id: transaction.user_id } });
    // The @username may have changed since the request: the current one.
    const username = user?.telegram_username || data.stars_username || null;

    if (!Number.isInteger(stars) || stars <= 0 || !username) {
      throw AppError.badRequest('Withdraw request Stars details are missing');
    }

    const moderatorId = data.approved_by ?? null;
    const quote = await StarsTreasury().quote(stars, moderatorId, { recipient: username });

    try {
      const paid = await StarsTreasury().pay(quote.id, moderatorId);

      return {
        payout_currency: 'STARS',
        payout_stars: stars,
        payout_username: username,
        payout_topup_id: quote.id,
        payout_ton_cost: paid.ton_cost,
        payout_usdt_cost: paid.usdt_cost,
      };
    } catch (error) {
      const status = await StarsTreasury().statusOf(quote.id).catch(() => 'unknown');

      if (['paying', 'unknown', 'success'].includes(status)) {
        error.payoutMayHaveBeenSent = true;
      }

      throw error;
    }
  }

  // What the withdrawal form needs: which methods the user can use, their
  // minimums, the gift catalogue and a non-binding estimate for `value`.
  async getWithdrawOptions(userId, value) {
    const TelegramPayments = require('../../services/TelegramPayments');
    const CryptoBotPayments = require('../../services/CryptoBotPayments');
    const user = await User.findOne({
      where: {
        id: userId
      }
    });

    if (!user) {
      throw AppError.notFound('User not found');
    }

    const hasTelegram = Boolean(user.telegram_id);
    const estimate = await Pricing.getPayoutEstimate(value);
    let gifts = [];
    let giftsLoaded = true;

    try {
      // Collectibles from the platform's stock, then upgradable gifts the bot
      // can buy from Telegram (when Telegram has any on sale).
      const stockGifts = await GiftStock().listForPlayers();
      const storeGifts = await TelegramPayments.getAvailableGifts().catch(() => []);
      gifts = [...stockGifts, ...storeGifts];
    } catch (_error) {
      giftsLoaded = false;
    }

    // Collections on Telegram's market: a list to pick from; their models
    // come from GET /transactions/withdraw/market-gifts.
    const marketCollections = await GiftMarket().collectionsForPlayers().catch(() => []);

    return {
      hasTelegram,
      // Still to be bet before the whole balance can be withdrawn.
      wager_remaining: Number(user.wager_remaining || 0),
      // Deposited in Stars recently: can be bet, withdrawn from `until`.
      stars_hold: await this.getStarsHold(user.id).then((hold) => ({ amount: hold.amount, until: hold.until ? hold.until.toISOString() : null })),
      methods: {
        ton: {
          available: true,
          min: WithdrawalsConfig.minTon,
          currency: 'TON',
          estimate: estimate.TON,
        },
        cryptobot: {
          available: hasTelegram && CryptoBotPayments.isConfigured(),
          configured: CryptoBotPayments.isConfigured(),
          min: WithdrawalsConfig.minCryptoBot,
          currency: WithdrawalsConfig.cryptoBotAsset,
          estimate: estimate[WithdrawalsConfig.cryptoBotAsset] ?? null,
        },
        gift: {
          available: hasTelegram && ((giftsLoaded && gifts.length > 0) || marketCollections.length > 0),
          configured: giftsLoaded,
          gifts,
          market_collections: marketCollections,
          // Market gifts reach only players who wrote to this account.
          market_account: await GiftMarket().accountUsername().catch(() => null),
        },
        stars: await (async () => {
          const config = starsWithdrawConfig();
          const configured = await starsWithdrawAvailable();
          return {
            available: hasTelegram && configured && Boolean(user.telegram_username),
            configured,
            // Stars go to this @username; null: the player has none.
            username: user.telegram_username || null,
            min: config.min,
            max: config.max,
            usd_per_star: config.usdPerStar,
          };
        })(),
      }
    };
  }

  // tonAmount is the already converted payout, not the balance amount.
  async withdraw(transaction, tonAmount) {
    const payoutAddress = transaction.reason_data?.payout_address;

    if (!payoutAddress) {
      throw AppError.badRequest('Withdraw request payout address is missing');
    }

    if (!Number.isFinite(tonAmount) || tonAmount <= 0) {
      throw AppError.badRequest('Withdraw payout amount is invalid');
    }

    // The comment names the request, so the payout can be found on chain.
    await sendTon(payoutAddress, tonAmount, buildTonPayoutComment(transaction.id));
  }

  async getTransactions(userId) {
    const transactions = await Transaction.findAll({
      where: {
        user_id: userId
      }
    });

    return transactions.map(serializeTransaction);
  }

  // Withdrawal requests for the moderators' page, newest first, with who
  // asked. status: 'pending' | 'processing' | 'completed' | 'rejected' | 'all'.
  async listWithdrawals({ status = 'pending', limit = 100 } = {}) {
    const where = { reason: WITHDRAW_REASON };

    if (status === WITHDRAW_STATUS_PENDING) {
      // Requests from before the status field count as pending.
      where[Op.and] = [Sequelize.literal(`COALESCE("transactions"."reason_data"->>'status', 'pending') = 'pending'`)];
    } else if (status !== 'all') {
      where[Op.and] = [Sequelize.where(Sequelize.literal(`"transactions"."reason_data"->>'status'`), status)];
    }

    const rows = await Transaction.findAll({
      where,
      include: [{ model: User, attributes: ['id', 'name', 'email', 'telegram_id', 'balance'] }],
      order: [['id', status === WITHDRAW_STATUS_PENDING ? 'ASC' : 'DESC']],
      limit: Math.min(Math.max(Number(limit) || 100, 1), 500),
    });

    const counts = await Transaction.findAll({
      attributes: [
        [Sequelize.literal(`COALESCE("reason_data"->>'status', 'pending')`), 'status'],
        [Sequelize.fn('COUNT', Sequelize.col('id')), 'count'],
      ],
      where: { reason: WITHDRAW_REASON },
      group: [Sequelize.literal(`COALESCE("reason_data"->>'status', 'pending')`)],
      raw: true,
    });

    return {
      counts: Object.fromEntries(counts.map((row) => [row.status, Number(row.count)])),
      items: rows.map((row) => {
        const data = row.reason_data || {};

        return {
          id: row.id,
          status: getWithdrawStatus(row),
          amount: row.amount,
          created_at: row.createdAt,
          method: data.method || WITHDRAW_METHOD_TON,
          payout_address: data.payout_address || null,
          payout_asset: data.payout_asset || null,
          gift_name: data.gift_name || null,
          gift_emoji: data.gift_emoji || null,
          gift_source: data.gift_source || null,
          // A prize of the weekly draw (no money of the player's behind it).
          prize: Boolean(data.prize),
          // Market gifts: the cheapest listing at the request, the most the
          // purchase may cost on approval, and what was delivered.
          market_floor_stars: data.market_floor_stars ?? null,
          market_max_stars: data.market_max_stars ?? null,
          payout_source: data.payout_source || null,
          payout_gift_name: data.payout_gift_name || null,
          payout_stars: data.payout_stars ?? null,
          // Stars withdrawals: how many, and to which @username.
          stars: data.stars ?? null,
          stars_username: data.payout_username || data.stars_username || null,
          payout_amount: data.payout_amount ?? null,
          payout_currency: data.payout_currency || null,
          payout_error: data.payout_error || null,
          payout_uncertain: Boolean(data.payout_uncertain),
          payout_attempts: Number(data.payout_attempts || 0),
          user: row.user
            ? {
              id: row.user.id,
              name: row.user.name,
              email: row.user.email,
              telegram_id: row.user.telegram_id,
              balance: row.user.balance,
            }
            : null,
        };
      }),
    };
  }

  async getAllTransactions() {
    const transactions = await Transaction.findAll();
    return transactions.map(serializeTransaction);
  }

  async increase(userId, amount, reason, reasonData, executed, t) {
    return this.createLedgerEntry({
      userId, amount, type: 'increase', reason, reasonData, executed, t
    });
  }

  // options.requireFunds makes the debit fail with 409 instead of driving the
  // balance negative; the check runs under the user row lock.
  async decrease(userId, amount, reason, reasonData, executed, t, options = {}) {
    return this.createLedgerEntry({
      userId, amount, type: 'decrease', reason, reasonData, executed, t,
      requireFunds: Boolean(options.requireFunds)
    });
  }

  // A game server's balance change, applied at most once per reference
  // ("crash:bet:<play id>"). A repeated call - a retry after a timeout, a
  // recovery after a restart - changes nothing and reports `replayed`.
  async applyReferencedEntry({ userId, amount, type, reason, reference, reverses = null, requireFunds = false }) {
    return sequelize.transaction(async (dbTransaction) => {
      // Serialises requests with the same reference, so the check below and
      // the insert cannot interleave (the unique index backs this up).
      await sequelize.query('SELECT pg_advisory_xact_lock(hashtext(:reference));', {
        replacements: { reference },
        transaction: dbTransaction,
      });

      const existing = await this.findByReference(reference, dbTransaction);

      if (existing) {
        if (existing.user_id !== userId) {
          throw AppError.conflict('The reference belongs to another player');
        }

        return {
          transaction: existing,
          replayed: true,
          ...(await this.getBalanceState(userId, dbTransaction)),
        };
      }

      return this.createLedgerEntry({
        userId,
        amount,
        type,
        reason,
        reasonData: { reference, ...(reverses ? { reverses } : {}) },
        executed: true,
        t: dbTransaction,
        requireFunds,
      });
    });
  }

  async findByReference(reference, t) {
    return Transaction.findOne({
      where: Sequelize.where(Sequelize.literal(`"reason_data"->>'reference'`), String(reference)),
      transaction: t,
    });
  }

  // Every balance change goes through here: the user row is locked first, the
  // ledger row is written, and the stored balance is moved by the same amount.
  async createLedgerEntry({ userId, amount, type, reason, reasonData, executed, t, requireFunds = false }) {
    const normalizedAmount = parseAmount(amount);

    return this.inTransaction(t, async (dbTransaction) => {
      const user = await this.lockUser(userId, dbTransaction);

      if (requireFunds && user.balance < normalizedAmount) {
        throw AppError.conflict('The balance is insufficient');
      }

      const transaction = await Transaction.create({
        user_id: userId,
        amount: normalizedAmount,
        type,
        reason,
        reason_data: reasonData || {},
        executed_at: executed ? new Date() : null
      }, { transaction: dbTransaction });

      const signedAmount = getSignedAmount(transaction);
      const balanceState = transaction.executed_at
        ? await this.applyBalanceDelta(userId, signedAmount, 0, dbTransaction)
        : await this.applyBalanceDelta(
          userId,
          0,
          UNCLAIMED_REASONS.includes(reason) ? signedAmount : 0,
          dbTransaction
        );

      if (transaction.executed_at) {
        await this.applyWager(userId, reason, type, normalizedAmount, dbTransaction, transaction);

        if (await this.grantFirstDepositBonus(transaction, dbTransaction)) {
          return { transaction, ...(await this.getBalanceState(userId, dbTransaction)) };
        }
      }

      return {
        transaction,
        ...balanceState
      };
    });
  }

  // Moves a pending ledger row to executed and applies it to the balance.
  // The caller must hold the user row lock and the transaction row lock.
  async executeLedgerEntry(transaction, dbTransaction, reasonDataPatch = null) {
    const signedAmount = getSignedAmount(transaction);
    const wasUnclaimed = UNCLAIMED_REASONS.includes(transaction.reason);

    transaction.executed_at = new Date();

    if (reasonDataPatch) {
      transaction.reason_data = {
        ...transaction.reason_data,
        ...reasonDataPatch,
      };
    }

    await transaction.save({ transaction: dbTransaction });

    const balanceState = await this.applyBalanceDelta(
      transaction.user_id,
      signedAmount,
      wasUnclaimed ? -signedAmount : 0,
      dbTransaction
    );

    // A deposit that waited for its payment has now come in.
    if (await this.grantFirstDepositBonus(transaction, dbTransaction)) {
      return this.getBalanceState(transaction.user_id, dbTransaction);
    }

    return balanceState;
  }

  // The bonus a first deposit of this size brings (0: none).
  firstDepositBonusFor(amount) {
    const config = BonusConfig();
    if (!config.enabled || !(config.percent > 0) || !(config.max > 0)) return 0;
    return Math.min(roundMoney((Number(amount) || 0) * config.percent / 100), config.max);
  }

  // Whether the player has had a money deposit or the bonus already.
  // `exceptId`: the deposit being credited right now.
  async hasFirstDepositBehind(userId, t, exceptId = null) {
    const earlier = await Transaction.count({
      where: {
        user_id: userId,
        ...(exceptId ? { id: { [Op.ne]: exceptId } } : {}),
        [Op.or]: [
          { reason: BONUS_REASON },
          { reason: { [Op.in]: BONUS_DEPOSIT_REASONS }, type: 'increase', executed_at: { [Op.ne]: null } },
        ],
      },
      transaction: t,
    });
    return earlier > 0;
  }

  // For the deposit form: what the player would get on top of this amount.
  async getFirstDepositBonusOffer(userId, amount) {
    const config = BonusConfig();
    const available = Boolean(config.enabled) && !(await this.hasFirstDepositBehind(userId));
    return {
      available,
      percent: config.percent || 0,
      max: config.max || 0,
      wager_multiplier: config.wagerMultiplier || 0,
      min_cashout_multiplier: WageringConfig().minCashoutMultiplier || 0,
      amount: available ? this.firstDepositBonusFor(amount) : 0,
    };
  }

  // Credits the bonus with a player's first money deposit and sets what has
  // to be bet before it can leave. The caller holds the user row lock, so
  // two deposits arriving together cannot both be the first. Returns the
  // bonus transaction, or null when there is none.
  async grantFirstDepositBonus(deposit, dbTransaction) {
    if (deposit.type !== 'increase' || !deposit.executed_at || !BONUS_DEPOSIT_REASONS.includes(deposit.reason)) {
      return null;
    }

    const bonus = this.firstDepositBonusFor(deposit.amount);
    if (!(bonus > 0) || await this.hasFirstDepositBehind(deposit.user_id, dbTransaction, deposit.id)) {
      return null;
    }

    const config = BonusConfig();
    const wager = roundMoney(bonus * (config.wagerMultiplier || 0));
    const { transaction } = await this.createLedgerEntry({
      userId: deposit.user_id,
      amount: bonus,
      type: 'increase',
      reason: BONUS_REASON,
      reasonData: { kind: FIRST_DEPOSIT_BONUS, deposit_id: deposit.id, percent: config.percent, wager },
      executed: true,
      t: dbTransaction,
    });

    if (wager > 0) {
      await this.changeWagerRemaining(deposit.user_id, wager, dbTransaction);
    }

    Audit.log('bonus.first_deposit.granted', null, {
      userId: deposit.user_id, depositId: deposit.id, deposit: Number(deposit.amount), bonus, wager,
    });
    return transaction;
  }

  // Takes a first deposit bonus back with its deposit (a refunded Stars
  // payment): the bonus leaves the balance and its wagering is dropped.
  async revokeFirstDepositBonus(deposit, dbTransaction) {
    const bonus = await Transaction.findOne({
      where: {
        user_id: deposit.user_id,
        reason: BONUS_REASON,
        [Op.and]: [Sequelize.where(Sequelize.literal(`("reason_data"->>'deposit_id')`), String(deposit.id))],
      },
      transaction: dbTransaction,
      lock: dbTransaction.LOCK.UPDATE,
    });

    if (!bonus || bonus.reason_data?.revoked_at) return null;

    bonus.reason_data = { ...bonus.reason_data, revoked_at: new Date().toISOString() };
    bonus.changed('reason_data', true);
    await bonus.save({ transaction: dbTransaction });

    await this.decrease(deposit.user_id, bonus.amount, BONUS_REVOKED_REASON, {
      bonus_id: bonus.id, deposit_id: deposit.id,
    }, true, dbTransaction);
    await this.changeWagerRemaining(deposit.user_id, -(Number(bonus.reason_data?.wager) || 0), dbTransaction);

    Audit.log('bonus.first_deposit.revoked', null, { userId: deposit.user_id, depositId: deposit.id, bonus: Number(bonus.amount) });
    return bonus;
  }

  async collect(userId) {
    return sequelize.transaction(async (transaction) => {
      await this.lockUser(userId, transaction);

      const pendingRewards = await Transaction.findAll({
        where: {
          user_id: userId,
          reason: {
            [Op.in]: UNCLAIMED_REASONS
          },
          executed_at: {
            [Op.is]: null
          }
        },
        transaction,
        lock: transaction.LOCK.UPDATE
      });

      if (pendingRewards.length === 0) {
        return this.getBalanceState(userId, transaction);
      }

      await Transaction.update(
        {
          executed_at: new Date()
        },
        {
          where: {
            id: {
              [Op.in]: pendingRewards.map((item) => item.id)
            }
          },
          transaction
        }
      );

      const total = Money.roundAmount(
        pendingRewards.reduce((sum, item) => sum + getSignedAmount(item), 0)
      );

      return this.applyBalanceDelta(userId, total, -total, transaction);
    });
  }

  async inTransaction(t, fn) {
    return t ? fn(t) : sequelize.transaction(fn);
  }

  async lockUser(userId, t) {
    const user = await User.findOne({
      where: {
        id: userId
      },
      transaction: t,
      lock: t.LOCK.UPDATE
    });

    if (!user) {
      throw AppError.notFound('User not found');
    }

    return user;
  }

  // Locks the owner first and the ledger row second, the same order
  // createLedgerEntry and collect use.
  async lockTransactionWithUser(transactionId, t) {
    const snapshot = await Transaction.findOne({
      where: {
        id: transactionId
      },
      transaction: t
    });

    if (!snapshot) {
      throw AppError.notFound('Transaction not found');
    }

    await this.lockUser(snapshot.user_id, t);

    return Transaction.findOne({
      where: {
        id: transactionId
      },
      transaction: t,
      lock: t.LOCK.UPDATE
    });
  }

  // Wagering (users.wager_remaining): a deposit by gift and a first deposit
  // bonus add what has to be bet before it can be withdrawn; a bet takes off
  // what it covers. A bet counts when it is lost or cashed out at the
  // configured multiplier or above: one cashed out lower, or returned by the
  // game, gives back what it took off (kept on the bet as `wagered`).
  // The caller holds the user row lock.
  async applyWager(userId, reason, type, amount, t, transaction = null) {
    if (reason === GIFT_DEPOSIT_REASON && type === 'increase') {
      const delta = Number(amount) * Math.max(Number(GiftMarketConfig().depositWagerMultiplier) || 0, 0);
      if (delta > 0) await this.changeWagerRemaining(userId, delta, t);
      return;
    }

    if (reason === BET_REASON && type === 'decrease') {
      const covered = roundMoney(Math.min(Number(amount), await this.getWagerRemaining(userId, t)));
      if (!(covered > 0)) return;

      await this.changeWagerRemaining(userId, -covered, t);
      if (transaction) {
        transaction.reason_data = { ...transaction.reason_data, wagered: covered };
        transaction.changed('reason_data', true);
        await transaction.save({ transaction: t });
      }
      return;
    }

    if (type !== 'increase' || !transaction) return;

    // What the game pays back for a bet: "crash:win:<play>" answers
    // "crash:bet:<play>"; a return names the bet it reverses.
    const reference = String(transaction.reason_data?.reference || '');
    let betReference = null;
    let counts = true;

    if (reason === BET_RETURN_REASON && transaction.reason_data?.reverses) {
      betReference = String(transaction.reason_data.reverses);
      counts = false;
    } else if (reason === WIN_REASON && /:win:/.test(reference)) {
      betReference = reference.replace(':win:', ':bet:');
    }

    if (!betReference) return;

    const bet = await this.findByReference(betReference, t);
    const wagered = Number(bet?.reason_data?.wagered) || 0;
    if (!bet || bet.user_id !== userId || !(wagered > 0) || bet.reason_data?.wager_returned) return;

    if (counts) {
      const minMultiplier = Number(WageringConfig().minCashoutMultiplier) || 0;
      const multiplier = Number(bet.amount) > 0 ? Number(amount) / Number(bet.amount) : 0;
      // To the cent, as the amounts are: 1.5x of a bet of 0.10 is 0.15.
      if (!(minMultiplier > 0) || multiplier >= minMultiplier - 1e-9) return;
    }

    bet.reason_data = { ...bet.reason_data, wager_returned: true };
    bet.changed('reason_data', true);
    await bet.save({ transaction: t });
    await this.changeWagerRemaining(userId, wagered, t);
  }

  async changeWagerRemaining(userId, delta, t) {
    if (!delta) return;
    await sequelize.query(
      `UPDATE "users" SET "wager_remaining" = GREATEST("wager_remaining" + CAST(:delta AS DECIMAL(18, 2)), 0) WHERE "id" = :userId;`,
      { replacements: { userId, delta: Number(delta).toFixed(2) }, transaction: t }
    );
  }

  // What still has to be bet before the whole balance can be withdrawn.
  async getWagerRemaining(userId, t) {
    const user = await User.findOne({ where: { id: userId }, attributes: ['wager_remaining'], transaction: t });
    return user ? Number(user.wager_remaining) : 0;
  }

  async applyBalanceDelta(userId, balanceDelta, unclaimedDelta, t) {
    const [rows] = await sequelize.query(
      `UPDATE "users"
         SET "balance" = "balance" + CAST(:balanceDelta AS DECIMAL(18, 2)),
             "unclaimed_balance" = "unclaimed_balance" + CAST(:unclaimedDelta AS DECIMAL(18, 2)),
             "updatedAt" = NOW()
       WHERE "id" = :userId
       RETURNING "balance", "unclaimed_balance";`,
      {
        replacements: {
          userId,
          balanceDelta: Number(balanceDelta || 0).toFixed(2),
          unclaimedDelta: Number(unclaimedDelta || 0).toFixed(2),
        },
        transaction: t
      }
    );

    if (!rows || rows.length === 0) {
      throw AppError.notFound('User not found');
    }

    return {
      balance: Number(rows[0].balance),
      unclaimed_balance: Number(rows[0].unclaimed_balance)
    };
  }

  async getBalanceState(userId, t) {
    const user = await User.findOne({
      where: {
        id: userId
      },
      attributes: ['id', 'balance', 'unclaimed_balance'],
      transaction: t
    });

    if (!user) {
      throw AppError.notFound('User not found');
    }

    return {
      balance: user.balance,
      unclaimed_balance: user.unclaimed_balance
    };
  }

  async getStats(userId) {
    const collectedList = await Storage.db.transaction.findAll({
      where: {
        user_id: userId,
        reason: {
          [Op.in]: ['rakeback', 'agency']
        },
        executed_at: {
          [Op.not]: null
        },
      },
      order: [['executed_at', 'DESC']]
    })

    const uncollectedList = await Transaction.findAll(
      {
        where: {
          user_id: userId,
          reason: {
            [Op.in]: ['rakeback', 'agency']
          },
          executed_at: {
            [Op.is]: null
          }
        }
      }
    );

    const uncollectedTotal = Money.sumAmounts(uncollectedList.map(item => item.amount));
    const lastCollection = collectedList[0] ? collectedList[0].executed_at : null;

    return { uncollectedTotal, lastCollection }
  }

  // Rebuilds the stored balance from the ledger. Regular operations no longer
  // call this: it is a reconciliation tool for checking or repairing drift.
  async recalculateUserBalance(userId, t) {
    return this.inTransaction(t, async (dbTransaction) => {
      await this.lockUser(userId, dbTransaction);

      const [rows] = await sequelize.query(
        `SELECT
           COALESCE(SUM(CASE WHEN "executed_at" IS NOT NULL
             THEN (CASE WHEN "type" = 'increase' THEN "amount" ELSE -"amount" END) ELSE 0 END), 0) AS "balance",
           COALESCE(SUM(CASE WHEN "executed_at" IS NULL AND "reason" IN (:unclaimedReasons)
             THEN (CASE WHEN "type" = 'increase' THEN "amount" ELSE -"amount" END) ELSE 0 END), 0) AS "unclaimed_balance"
         FROM "transactions"
         WHERE "user_id" = :userId;`,
        {
          replacements: {
            userId,
            unclaimedReasons: UNCLAIMED_REASONS,
          },
          transaction: dbTransaction
        }
      );

      const balance = Money.roundAmount(rows[0].balance);
      const unclaimedBalance = Money.roundAmount(rows[0].unclaimed_balance);

      await User.update({
        balance,
        unclaimed_balance: unclaimedBalance
      }, {
        where: {
          id: userId
        },
        transaction: dbTransaction
      });

      return {
        balance,
        unclaimed_balance: unclaimedBalance
      };
    });
  }

  /*async updateUserBalance(userId) {
    const JETTON_MASTER_ADDRESS = "EQBux4y2fbAgeY1K8tJqdmJSW6M41byfOcIjZMPxqsImaGOd"; // master токена

    // Находим кошелёк пользователя
    const wallet = await Wallet.findOne({
      where: { user_id: userId },
    });

    if (!wallet) throw 'USER_DOES_NOT_HAVE_WALLET';

    const endpoint = await getHttpEndpoint({ network: "testnet" }); // или mainnet
    const client = new TonClient({ endpoint });

    const USER_ADDRESS = Address.parse(wallet.address);
    const MASTER_ADDRESS = Address.parse(JETTON_MASTER_ADDRESS);

    const sliceArg = beginCell().storeAddress(USER_ADDRESS).endCell();

    let jettonWalletAddress;

    // Пытаемся получить адрес JettonWallet
    try {
      const code = await client.runMethod(MASTER_ADDRESS, "get_wallet_address", [
        { type: "slice", cell: sliceArg }
      ]);
      jettonWalletAddress = code.stack.readAddress();
    } catch (err) {
      console.log("JettonWallet ещё не создан для пользователя", wallet.address);
    }

    let balance = 0;

    if (jettonWalletAddress) {
      try {
        const walletData = await client.runMethod(jettonWalletAddress, "get_wallet_data", []);
        const balanceRaw = walletData.stack.readBigNumber();
        balance = Number(balanceRaw) / 1e9; // учитываем decimals
      } catch (err) {
        console.log("Не удалось получить баланс Jetton:", err);
      }
    }

    // Обновляем баланс пользователя в базе
    await Storage.db.user.update(
      { balance },
      { where: { id: userId } }
    );

    return balance;
  }*/
}

// Errors after the transfer may have reached the network are marked
// `payoutMayHaveBeenSent`: the caller must not send it again.
function mayHaveBeenSent(error) {
  const wrapped = error instanceof Error ? error : new Error(String(error));
  wrapped.payoutMayHaveBeenSent = true;
  return wrapped;
}

async function sendTon(to, value, comment) {
  const TonTreasury = require('../../services/TonTreasury');
  const { wallet, key } = await TonTreasury.open();

  const client = TonTreasury.client();

  const walletContract = client.open(wallet);
  const seqno = await TonTreasury.withRetry(() => walletContract.getSeqno());

  // From here on the transfer may reach the network even if a call fails.
  try {
    await walletContract.sendTransfer({
      secretKey: key.secretKey,
      seqno: seqno,
      sendMode: TonTreasury.sendMode(),
      messages: [
        internal({
          to: to,
          // Whole nanotons as a bigint: no float rounding on the way out.
          value: BigInt(Math.round(value * 1000000000)),
          body: comment || "",
          bounce: false,
        })
      ]
    });
  } catch (error) {
    throw mayHaveBeenSent(error);
  }

  // Confirmed once the wallet's seqno moves on.
  const deadline = Date.now() + TON_CONFIRM_TIMEOUT_MS;
  let currentSeqno = seqno;

  while (currentSeqno === seqno) {
    if (Date.now() > deadline) {
      throw mayHaveBeenSent(new Error('The TON transfer was not confirmed in time'));
    }

    await sleep(1500);

    try {
      currentSeqno = await walletContract.getSeqno();
    } catch (_error) {
      // A failed check is retried until the deadline.
    }
  }
}

function buildTonPayoutComment(transactionId) {
  return `Withdrawal #${transactionId}`;
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

let Transactions = new TransactionsController();

module.exports = Transactions;

function getSignedAmount(transaction) {
  return transaction.type === 'increase' ? transaction.amount : -transaction.amount;
}

function getDepositTtlMs(reason) {
  const minutes = reason === CRYPTOBOT_DEPOSIT_REASON
    ? Number(DepositsConfig.cryptoBotTtlMinutes)
    : Number(DepositsConfig.walletTtlMinutes);

  return (Number.isFinite(minutes) && minutes > 0 ? minutes : 30) * 60_000;
}

function buildDepositExpiry(reason) {
  return new Date(Date.now() + getDepositTtlMs(reason)).toISOString();
}

function parseAmount(value) {
  try {
    return Money.normalizeAmount(value);
  } catch (error) {
    throw AppError.badRequest(error.message);
  }
}

function parseWithdrawAmount(value, minimum) {
  const amount = parseAmount(value);
  const min = Number(minimum);

  if (Number.isFinite(min) && amount < min) {
    throw AppError.badRequest(`Minimum withdrawal amount is ${min}`);
  }

  return amount;
}

function buildPayoutQuoteData(payout) {
  return {
    payout_amount: payout.amount,
    payout_currency: payout.currency,
    payout_usd_amount: payout.usdAmount,
    payout_rate_usd: payout.rateUsd,
    payout_rate_at: payout.ratesUpdatedAt,
  };
}

// The same TON address may be written in raw ("0:ab..") or user-friendly
// ("UQ..", "EQ..") form.
function isSameTonAddress(left, right) {
  const { Address } = require('@ton/ton');

  try {
    return Address.parse(String(left).trim()).equals(Address.parse(String(right).trim()));
  } catch (_error) {
    return String(left).trim() === String(right).trim();
  }
}

function parsePayoutAddress(value) {
  const address = String(value || '').trim();

  if (address.length < 16) {
    throw AppError.badRequest('TON address is invalid');
  }

  return address;
}

function getWithdrawStatus(transaction) {
  if (transaction.reason !== WITHDRAW_REASON) {
    return transaction.executed_at ? WITHDRAW_STATUS_COMPLETED : WITHDRAW_STATUS_PENDING;
  }

  return transaction.reason_data?.status || WITHDRAW_STATUS_PENDING;
}

function getTransactionStatus(transaction) {
  if (transaction.reason === WITHDRAW_REASON) {
    return getWithdrawStatus(transaction);
  }

  if (transaction.executed_at) {
    return WITHDRAW_STATUS_COMPLETED;
  }

  if (
    PENDING_DEPOSIT_REASONS.includes(transaction.reason) &&
    transaction.reason_data?.status === DEPOSIT_STATUS_EXPIRED
  ) {
    return DEPOSIT_STATUS_EXPIRED;
  }

  return WITHDRAW_STATUS_PENDING;
}

function serializeTransaction(transaction) {
  const payload = transaction.toJSON();

  return {
    ...payload,
    status: getTransactionStatus(transaction)
  };
}

function buildWalletDepositMemo(userId) {
  return `topup:${userId}:${Date.now()}`;
}
