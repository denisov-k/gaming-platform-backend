const {Op, Sequelize} = require("sequelize");
const Storage = require("../../services/Storage");
const Transaction = Storage.db.transaction;
const User = Storage.db.user;

class TransactionsController {

  async deposit(walletId, value, reasonData) {
    const user = await User.findOne({
      where: {
        wallet_id: walletId
      }
    })

    if (!user) {
      console.error('Deposit error: No have user with specified wallet');
      return;
    }

    await this.increase(user.id, value, 'deposit', reasonData, true);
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

  async getTransactions(userId) {
    const transactions = await Transaction.findAll({
      where: {
        user_id: userId,
        executed_at: {
          [Op.not]: null
        }
      },
      attributes: [
        'reason',
        'type',
        [Sequelize.fn('SUM', Sequelize.col('amount')), 'amount'],
        'executed_at',
      ],
      group: ['type', 'executed_at', 'reason'],
      order: [[Sequelize.col("executed_at"), "DESC"]],
    });

    return transactions.map(transaction => transaction);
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
}

let Transactions = new TransactionsController();

module.exports = Transactions;