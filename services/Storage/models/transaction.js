module.exports = (sequelize, Sequelize) => {
  return sequelize.define("transactions", {
    type: {
      type: Sequelize.STRING
    },
    reason: {
      type: Sequelize.STRING
    },
    reason_data: {
      type: Sequelize.JSONB
    },
    amount: {
      type: Sequelize.FLOAT
    },
    executed_at: {
      type: Sequelize.DATE
    }
  });
};