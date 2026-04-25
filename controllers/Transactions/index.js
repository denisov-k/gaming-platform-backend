const {Op, Sequelize} = require("sequelize");
const Config = require('../../services/Config').data['ton'];
const Storage = require("../../services/Storage");
const Transaction = Storage.db.transaction;
const User = Storage.db.user;
const Wallet = Storage.db.wallet;
const sequelize = Storage.db.sequelize;
const AppError = require("../../services/HttpError");
const Money = require("../../services/Money");

const { mnemonicToWalletKey } = require("@ton/crypto");
const { getHttpEndpoint } = require("@orbs-network/ton-access");
const { TonClient, WalletContractV3R2, Address, internal, beginCell } = require("@ton/ton");

class TransactionsController {

  async connectWallet(address, chain, publicKey, walletStateInit, userId) {

    const existingWallet = await Wallet.findOne({
      where: {
        address: address.toLowerCase(),
      }
    })

    if (existingWallet)
      if (existingWallet.user_id !== userId)
        throw AppError.conflict('Wallet is already using')
      else
        return true;


    const wallet = {
      address: address.toLowerCase(),
      chain, publicKey,
      walletStateInit,
      user_id: userId
    };
    await Storage.db.wallet.create(wallet)

    await this.updateUserBalance(userId);

    return true;
  }

  async getWalletForDeposit() {
    const mnemonic = require('../../services/Config').data['ton']['mnemonic'];
    const key = await mnemonicToWalletKey(mnemonic.split(" "));
    const wallet = WalletContractV3R2.create({ publicKey: key.publicKey, workchain: 0 });

    return wallet.address.toString({ bounceable: false, testOnly: true, urlSafe: false });
  }

  async execute(id) {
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

    if (transaction.executed_at) {
      throw AppError.conflict('Transaction has already been executed');
    }

    if (transaction.type === 'decrease' && transaction.reason === 'withdraw') {
      await this.withdraw(transaction);
    }

    transaction.executed_at = new Date();
    await transaction.save();

    return this.updateUserBalance(transaction.user_id);
  }

  async withdrawRequest(userId, value) {
    const normalizedValue = parseAmount(value);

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

      const wallet = await Wallet.findOne({
        where: {
          user_id: userId
        },
        transaction
      })

      if (!wallet) {
        throw AppError.badRequest("User hasn't connected wallet");
      }

      return this.decrease(user.id, normalizedValue, 'withdraw', { wallet_id: wallet.id }, false, transaction);
    });
  }

  async withdraw(transaction) {
    const wallet = await Wallet.findOne({
      where: {
        id: transaction.reason_data.wallet_id
      }
    })
    if (!wallet)
      throw AppError.notFound(`Wallet with id ${transaction.reason_data.wallet_id} does not exist`);

    try {
      await sendTon(wallet.address, transaction.amount);
    } catch (err) {
      console.error(err);
      throw err;
    }
  }

  async deposit(address, value, reasonData) {
    const normalizedValue = parseAmount(value);
    const normalizedAddress = String(address).toLowerCase();

    if (reasonData?.hash) {
      const existingTransaction = await Transaction.findOne({
        where: {
          reason: 'deposit',
          [Op.and]: [
            Sequelize.where(Sequelize.json('reason_data.hash'), reasonData.hash)
          ]
        }
      });

      if (existingTransaction) {
        return this.updateUserBalance(existingTransaction.user_id);
      }
    }

    const wallet = await Wallet.findOne({
      where: {
        address: normalizedAddress
      }
    })

    if (!wallet) {
      console.warn(`Wallet with address ${normalizedAddress} does not exist`);
      return null;
    }

    return this.increase(wallet.user_id, normalizedValue, 'deposit', reasonData, true);
  }

  async getLastDeposit(){
    return await Transaction.findOne({
      where: {
        type: "increase",
        reason: "deposit"
      },
      order: [[Sequelize.col("id"), "DESC"]],
    });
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
    return await Transaction.findAll({
      where: {
        user_id: userId
      }
    });
  }

  async getAllTransactions() {
    return await Transaction.findAll();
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

  // initialize ton rpc client on testnet
  const endpoint = await getHttpEndpoint({ network: "testnet" });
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
