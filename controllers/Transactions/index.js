const {Op, Sequelize} = require("sequelize");
const Config = require('../../services/Config').data['ton'];
const Storage = require("../../services/Storage");
const Transaction = Storage.db.transaction;
const User = Storage.db.user;
const Wallet = Storage.db.wallet;
const sequelize = Storage.db.sequelize;
const AppError = require("../../services/HttpError");
const Money = require("../../services/Money");
const Pricing = require("../../services/Pricing");

const { mnemonicToWalletKey } = require("@ton/crypto");
const { getHttpEndpoint } = require("@orbs-network/ton-access");
const { TonClient, WalletContractV3R2, internal } = require("@ton/ton");

const WITHDRAW_REASON = 'withdraw';
const WITHDRAW_REFUND_REASON = 'withdraw_refund';
const DEPOSIT_REASON = 'deposit';
const WALLET_DEPOSIT_REASON = 'deposit_wallet';
const CRYPTOBOT_DEPOSIT_REASON = 'deposit_cryptobot';
const WITHDRAW_STATUS_PENDING = 'pending';
const WITHDRAW_STATUS_COMPLETED = 'completed';
const WITHDRAW_STATUS_REJECTED = 'rejected';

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
      return sequelize.transaction(async (dbTransaction) => {
        const lockedTransaction = await Transaction.findOne({
          where: {
            id: transactionId
          },
          transaction: dbTransaction,
          lock: dbTransaction.LOCK.UPDATE
        });

        if (!lockedTransaction) {
          throw AppError.notFound('Transaction not found');
        }

        const withdrawStatus = getWithdrawStatus(lockedTransaction);

        if (withdrawStatus === WITHDRAW_STATUS_REJECTED) {
          throw AppError.conflict('Withdraw request has already been rejected');
        }

        if (withdrawStatus === WITHDRAW_STATUS_COMPLETED) {
          throw AppError.conflict('Withdraw request has already been completed');
        }

        await this.withdraw(lockedTransaction);

        lockedTransaction.reason_data = {
          ...lockedTransaction.reason_data,
          status: WITHDRAW_STATUS_COMPLETED,
          approved_at: new Date().toISOString(),
          approved_by: moderatorId,
        };

        await lockedTransaction.save({ transaction: dbTransaction });

        const balanceState = await this.updateUserBalance(lockedTransaction.user_id, dbTransaction);

        return {
          transaction: serializeTransaction(lockedTransaction),
          ...balanceState
        };
      });
    }

    if (transaction.executed_at) {
      throw AppError.conflict('Transaction has already been executed');
    }

    transaction.executed_at = new Date();
    await transaction.save();

    return this.updateUserBalance(transaction.user_id);
  }

  async reject(id, moderatorId = null) {
    const transactionId = Number(id);

    if (!Number.isInteger(transactionId) || transactionId <= 0) {
      throw AppError.badRequest('Transaction ID is invalid');
    }

    return sequelize.transaction(async (dbTransaction) => {
      const transaction = await Transaction.findOne({
        where: {
          id: transactionId
        },
        transaction: dbTransaction,
        lock: dbTransaction.LOCK.UPDATE
      });

      if (!transaction) {
        throw AppError.notFound('Transaction not found');
      }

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

      transaction.reason_data = {
        ...transaction.reason_data,
        status: WITHDRAW_STATUS_REJECTED,
        rejected_at: new Date().toISOString(),
        rejected_by: moderatorId,
      };

      await transaction.save({ transaction: dbTransaction });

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

      return {
        request: serializeTransaction(transaction),
        refund: serializeTransaction(refund.transaction),
        balance: refund.balance,
        unclaimed_balance: refund.unclaimed_balance
      };
    });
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
    const quote = await Pricing.getQuote(balanceAmount);
    const normalizedBalanceAmount = parseAmount(quote.balanceAmount);
    const walletPaymentAmount = Money.roundAmount(quote.methods.wallet.amount);
    const wallet = await Wallet.findOne({
      where: {
        user_id: userId
      }
    });

    if (!wallet) {
      throw AppError.conflict('Connect a TON wallet before using wallet top-up');
    }

    const treasuryAddress = await this.getTreasuryAddress();
    const memo = buildWalletDepositMemo(userId);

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
    };
  }

  async createCryptoBotDepositRequest(userId, balanceAmount, amount, asset, invoice) {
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
      const transaction = await Transaction.findOne({
        where: {
          id: transactionId
        },
        transaction: dbTransaction,
        lock: dbTransaction.LOCK.UPDATE
      });

      if (!transaction) {
        throw AppError.notFound('Transaction not found');
      }

      if (![WALLET_DEPOSIT_REASON, CRYPTOBOT_DEPOSIT_REASON].includes(transaction.reason)) {
        throw AppError.conflict('Transaction is not a pending deposit request');
      }

      if (transaction.executed_at) {
        return {
          transaction: serializeTransaction(transaction),
          ...(await this.updateUserBalance(transaction.user_id, dbTransaction))
        };
      }

      transaction.executed_at = new Date();
      transaction.reason_data = {
        ...transaction.reason_data,
        ...reasonDataPatch,
        status: WITHDRAW_STATUS_COMPLETED,
      };
      await transaction.save({ transaction: dbTransaction });

      const balanceState = await this.updateUserBalance(transaction.user_id, dbTransaction);

      return {
        transaction: serializeTransaction(transaction),
        ...balanceState
      };
    });
  }

  async getPendingWalletDepositRequests() {
    return Transaction.findAll({
      where: {
        reason: WALLET_DEPOSIT_REASON,
        executed_at: {
          [Op.is]: null
        }
      }
    });
  }

  async getPendingCryptoBotDepositRequests() {
    return Transaction.findAll({
      where: {
        reason: CRYPTOBOT_DEPOSIT_REASON,
        executed_at: {
          [Op.is]: null
        }
      }
    });
  }

  async getTreasuryAddress() {
    const key = await mnemonicToWalletKey(Config.mnemonic.split(" "));
    const wallet = WalletContractV3R2.create({ publicKey: key.publicKey, workchain: 0 });
    return wallet.address.toString();
  }

  async withdrawRequest(userId, value, address) {
    const normalizedValue = parseAmount(value);
    const payoutAddress = parsePayoutAddress(address);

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

      if (user.balance < normalizedValue) {
        throw AppError.conflict('The balance is insufficient');
      }

      const result = await this.decrease(
        user.id,
        normalizedValue,
        WITHDRAW_REASON,
        {
          payout_address: payoutAddress,
          status: WITHDRAW_STATUS_PENDING,
          requested_at: new Date().toISOString(),
        },
        true,
        transaction
      );

      return {
        ...result,
        transaction: serializeTransaction(result.transaction)
      };
    });
  }

  async withdraw(transaction) {
    const payoutAddress = transaction.reason_data?.payout_address;

    if (!payoutAddress) {
      throw AppError.badRequest('Withdraw request payout address is missing');
    }

    try {
      await sendTon(payoutAddress, transaction.amount);
    } catch (err) {
      console.error(err);
      throw err;
    }
  }

  async transfer(from, to, value) {
    const normalizedValue = parseAmount(value);
    const normalizedTarget = Number(to);

    if (!Number.isInteger(normalizedTarget) || normalizedTarget <= 0) {
      throw AppError.badRequest('The recipient does not exist');
    }

    return sequelize.transaction(async (transaction) => {
      const userSource = await User.findOne({
        where: {
          id: from
        },
        transaction,
        lock: transaction.LOCK.UPDATE
      });

      if (!userSource) {
        throw AppError.notFound('User not found');
      }

      if (userSource.balance < normalizedValue)
        throw AppError.conflict('User balance is insufficient');

      const userDestination = await User.findOne({
        where: {
          id: normalizedTarget
        },
        transaction,
        lock: transaction.LOCK.UPDATE
      });

      if (!userDestination)
        throw AppError.notFound('The recipient does not exist');

      if (userDestination.id === userSource.id)
        throw AppError.conflict('The recipient and the sender are the same');

      await this.decrease(from, normalizedValue, 'transfer', { destination: normalizedTarget }, true, transaction);
      return this.increase(normalizedTarget, normalizedValue, 'transfer', { source: from }, true, transaction);
    });
  }

  async getTransactions(userId) {
    const transactions = await Transaction.findAll({
      where: {
        user_id: userId
      }
    });

    return transactions.map(serializeTransaction);
  }

  async getAllTransactions() {
    const transactions = await Transaction.findAll();
    return transactions.map(serializeTransaction);
  }

  async increase(userId, amount, reason, reasonData, executed, t) {
    const normalizedAmount = parseAmount(amount);

    const transaction = await Transaction.create({
      user_id: userId,
      amount: normalizedAmount,
      type: 'increase',
      reason,
      reason_data: reasonData || {},
      executed_at: executed ? new Date() : null
    }, {transaction: t});

    const balanceState = await this.updateUserBalance(userId, t);

    return {
      transaction,
      ...balanceState
    };
  }

  async decrease(userId, amount, reason, reasonData, executed, t) {
    const normalizedAmount = parseAmount(amount);

    const transaction = await Transaction.create({
      user_id: userId,
      amount: normalizedAmount,
      type: 'decrease',
      reason,
      reason_data: reasonData || {},
      executed_at: executed ? new Date() : null
    }, {transaction: t});

    const balanceState = await this.updateUserBalance(userId, t);

    return {
      transaction,
      ...balanceState
    };
  }

  async collect(userId) {
    return sequelize.transaction(async (transaction) => {
      await Storage.db.transaction.update(
        {
          executed_at: Date.now()
        },
        {
          where: {
            user_id: userId,
            reason: {
              [Op.in]: ['rakeback', 'agency']
            },
            executed_at: {
              [Op.is]: null
            }
          },
          transaction
        }
      )

      return this.updateUserBalance(userId, transaction);
    });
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

  async updateUserBalance(userId, t) {
    const executedTransactions = await Storage.db.transaction.findAll({
      where: {
        user_id: userId,
        executed_at: {
          [Op.not]: null
        }
      },
      lock: false,
      transaction: t
    });

    const pendingTransactions = await Storage.db.transaction.findAll({
      where: {
        user_id: userId,
        reason: {
          [Op.in]: ['rakeback', 'agency']
        },
        executed_at: {
          [Op.is]: null
        }
      },
      lock: false,
      transaction: t
    });

    const balance = calculateBalance(executedTransactions);
    const unclaimedBalance = calculateBalance(pendingTransactions);

    await Storage.db.user.update({
      balance,
      unclaimed_balance: unclaimedBalance
    }, {
      where: {
        id: userId
      },
      lock: false,
      transaction: t
    });

    return {
      balance,
      unclaimed_balance: unclaimedBalance
    };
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

async function sendTon(to, value) {
  // open wallet v4 (notice the correct wallet version here)
  const mnemonic = Config.mnemonic;
  const key = await mnemonicToWalletKey(mnemonic.split(" "));
  const wallet = WalletContractV3R2.create({ publicKey: key.publicKey, workchain: 0 });

  const endpoint = await getHttpEndpoint({ network: Config.network || "testnet" });
  const client = new TonClient({ endpoint });

  // make sure wallet is deployed
  /*if (!await client.isContractDeployed(wallet.address)) {
    return console.log("wallet is not deployed");
  }*/

  const walletContract = client.open(wallet);
  const seqno = await walletContract.getSeqno();
  await walletContract.sendTransfer({
    secretKey: key.secretKey,
    seqno: seqno,
    messages: [
      internal({
        to: to,
        value: value * 1000000000,
        body: "", // optional comment
        bounce: false,
      })
    ]
  });

  // wait until confirmed
  let currentSeqno = seqno;
  while (currentSeqno === seqno) {
    console.log("waiting for transaction to confirm...");
    await sleep(1500);
    currentSeqno = await walletContract.getSeqno();
  }
  console.log("transaction confirmed!");
}
function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

let Transactions = new TransactionsController();

module.exports = Transactions;

function calculateBalance(transactions) {
  const total = transactions.reduce((accum, transaction) => {
    return transaction.type === 'increase' ? accum + transaction.amount : accum - transaction.amount;
  }, 0);

  return Money.roundAmount(total);
}

function parseAmount(value) {
  try {
    return Money.normalizeAmount(value);
  } catch (error) {
    throw AppError.badRequest(error.message);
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

  return transaction.executed_at ? WITHDRAW_STATUS_COMPLETED : WITHDRAW_STATUS_PENDING;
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
