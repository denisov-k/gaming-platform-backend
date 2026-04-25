const { createMoneyColumn } = require("./helpers");

module.exports = (sequelize, Sequelize) => {
  return sequelize.define("transactions", {
    type: {
      type: Sequelize.ENUM('increase', 'decrease'),
      allowNull: false
    },
    reason: {
      type: Sequelize.STRING,
      allowNull: false
    },
    reason_data: {
      type: Sequelize.JSONB,
      allowNull: false,
      defaultValue: {}
    },
    amount: createMoneyColumn('amount', Sequelize),
    executed_at: {
      type: Sequelize.DATE,
      allowNull: true
    }
  });
};
