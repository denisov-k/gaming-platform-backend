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
  }, {
    // Kept in sync with migration 003_deposit-hardening, which also adds the
    // expression indexes on reason_data that sync() cannot describe.
    indexes: [
      {
        name: 'transactions_user_id_executed_at_idx',
        fields: ['user_id', 'executed_at']
      },
      {
        name: 'transactions_pending_reason_idx',
        fields: ['reason'],
        where: {
          executed_at: null
        }
      }
    ]
  });
};
