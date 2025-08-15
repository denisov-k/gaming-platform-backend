const {randomUUID} = require("crypto");
module.exports = (sequelize, Sequelize) => {
  return sequelize.define("users", {
    id: {
      type: Sequelize.UUID,
      defaultValue: Sequelize.randomUUID,
      primaryKey: true,
    },
    name: {
      type: Sequelize.STRING
    },
    email: {
      type: Sequelize.STRING
    },
    password_hash: {
      type: Sequelize.STRING
    },
    telegram_id: {
      type: Sequelize.BIGINT
    },
    referrer_id: {
      type: Sequelize.INTEGER
    },
    balance: {
      type: Sequelize.FLOAT,
      defaultValue: 0
    },
    unclaimed_balance: {
      type: Sequelize.FLOAT,
      defaultValue: 0
    },
    rakeback: {
      type: Sequelize.INTEGER,
      defaultValue: 0
    },
    agency: {
      type: Sequelize.INTEGER,
      defaultValue: 0
    },
  });
};
