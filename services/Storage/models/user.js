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
    balance: createMoneyColumn('balance', Sequelize),
    unclaimed_balance: createMoneyColumn('unclaimed_balance', Sequelize),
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
