const {Op, Sequelize} = require("sequelize");
const Config = require('../../services/Config').data['ton'];
const Storage = require("../../services/Storage");
const Transaction = Storage.db.transaction;
const User = Storage.db.user;
const Wallet = Storage.db.wallet;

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
        throw new Error('Wallet is already using')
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
    const transaction = await Transaction.findOne({
      where: {
        id: id
      }
    })

    if (transaction.type === 'decrease' && transaction.reason === 'withdraw') {
      await this.withdraw(transaction);
    }

    transaction.executed_at = new Date();
    transaction.save();
  }

  async withdrawRequest(userId, value) {
    const user = await User.findOne({
      where: {
        id: userId
      }
    })

    if (user.balance < value) {
      throw new Error('The balance is insufficient');
    }

    const wallet = await Wallet.findOne({
      where: {
        user_id: userId
      }
    })

    if (!wallet) {
      throw new Error("User hasn't connected wallet");
    }

    await this.decrease(user.id, value, 'withdraw', { wallet_id: wallet.id }, false);
  }

  async withdraw(transaction) {
    const wallet = await Wallet.findOne({
      where: {
        id: transaction.reason_data.wallet_id
      }
    })
    if (!wallet)
      throw new Error(`Wallet with id ${transaction.wallet_id} is not exist`);

    try {
      await sendTon(wallet.address, transaction.amount);
    } catch (err) {
      console.error(err);
      throw err;
    }
  }

  async deposit(address, value, reasonData) {
    const wallet = await Wallet.findOne({
      where: {
        address: address
      }
    })

    if (!wallet) {
      console.error('No have specified wallet');
      return;
    }

    await this.increase(wallet.user_id, value, 'deposit', reasonData, true);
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
    const userSource = await User.findOne({
      where: {
        id: from
      }
    });

    if (userSource.balance < value)
      throw new Error('User balance is insufficient');

    const userDestination = await User.findOne({
      where: {
        id: to
      }
    });

    if (userDestination.id === userSource.id)
      throw new Error('The recipient and the sender are the same');

    if (!userDestination)
      throw new Error('The recipient does not exist');

    // TODO: Sync requests
    await this.decrease(from, value, 'transfer', { destination: to }, true);
    await this.increase(to, value, 'transfer', { source: from }, true);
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
    await Transaction.create({
      user_id: userId,
      amount,
      type: 'increase',
      reason,
      reason_data: reasonData,
      executed_at: executed ? Date.now() : null
    }, {transaction: t});

    return this.updateUserBalance(userId, t);
  }

  async decrease(userId, amount, reason, reasonData, executed, t) {
    await Transaction.create({
      user_id: userId,
      amount,
      type: 'decrease',
      reason,
      reason_data: reasonData,
      executed_at: executed ? Date.now() : null
    }, {transaction: t});

    return this.updateUserBalance(userId, t);
  }

  async collect(userId) {
    await Storage.db.transaction.update(
      {
        executed_at: Date.now()
      },
      {
        where: {
          user_id: userId,
          executed_at: {
            [Op.is]: null
          }
        }
      }
    )

    return this.updateUserBalance(userId);
  }

  async getStats(userId) {
    const collectedList = Storage.db.transaction.findAll({
      where: {
        user_id: userId,
        reason: {
          [Op.or]: ['rakeback, agency']
        },
        executed_at: {
          [Op.not]: null
        }
      }
    })

    const uncollectedList = await Transaction.findAll(
      {
        where: {
          user_id: userId,
          reason: {
            [Op.or]: ['rakeback, agency']
          },
          executed_at: {
            [Op.is]: null
          }
        }
      }
    );

    const uncollectedTotal = uncollectedList.reduce((accum, item) => accum + item.amount, 0);
    const lastCollection = collectedList[0] ? collectedList[0].executed_at : '15.03.2026';

    return { uncollectedTotal, lastCollection }
  }

  updateUserBalance(userId, t) {
    const executed = Storage.db.transaction.findAll({
      where: {
        user_id: userId,
        executed_at: {
          [Op.not]: null
        }
      },
      lock: false, transaction: t
    }).then((transactions) => {
      return transactions.reduce((accum, transaction) => {
        return transaction.type === 'increase' ? accum + transaction.amount : accum - transaction.amount;
      }, 0)
    }).then(async (balance) => {
      await Storage.db.user.update({
        balance: balance
      }, {
        where: {
          id: userId
        },
        lock: false, transaction: t
      });
      return balance;
    })

    const nonExecuted = Storage.db.transaction.findAll({
      where: {
        user_id: userId,
        executed_at: {
          [Op.is]: null
        }
      },
      lock: false, transaction: t
    }).then((transactions) => {
      return transactions.reduce((accum, transaction) => {
        return transaction.type === 'increase' ? accum + transaction.amount : accum - transaction.amount;
      }, 0)
    }).then(async (unclaimedBalance) => {
      await Storage.db.user.update({
        unclaimed_balance: unclaimedBalance
      }, {
        where: {
          id: userId
        },
        lock: false, transaction: t
      });
      return unclaimedBalance;
    })

    return Promise.all([executed, nonExecuted]);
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
