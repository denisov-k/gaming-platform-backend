const { createMoneyColumn } = require("./helpers");

module.exports = (sequelize, Sequelize) => {
  return sequelize.define("users", {
    name: {
      type: Sequelize.STRING,
      allowNull: true
    },
    email: {
      type: Sequelize.STRING,
      allowNull: true,
      unique: true,
      validate: {
        isEmail: true
      }
    },
    photo_url: {
      type: Sequelize.STRING,
      allowNull: true
    },
    password_hash: {
      type: Sequelize.STRING,
      allowNull: true
    },
    telegram_id: {
      type: Sequelize.BIGINT,
      allowNull: true,
      unique: true
    },
    referrer_id: {
      type: Sequelize.INTEGER,
      allowNull: true
    },
    // Traffic source tag of the link the account was created from; added by
    // migration 012_user-source. Reported by services/TrafficStats.
    source: {
      type: Sequelize.STRING(64),
      allowNull: true
    },
    balance: createMoneyColumn('balance', Sequelize),
    unclaimed_balance: createMoneyColumn('unclaimed_balance', Sequelize),
    // Still to be bet before the whole balance can be withdrawn (deposits by
    // gift raise it, bets lower it; migration 016).
    wager_remaining: createMoneyColumn('wager_remaining', Sequelize),
    rakeback: {
      type: Sequelize.INTEGER,
      allowNull: false,
      defaultValue: 0
    },
    agency: {
      type: Sequelize.INTEGER,
      allowNull: false,
      defaultValue: 0
    }
  });
};
