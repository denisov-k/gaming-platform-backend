module.exports = (sequelize, Sequelize) => {
  return sequelize.define("transactions", {
    type: {
      type: Sequelize.STRING
    },
    reason: {
      type: Sequelize.STRING
    },
    amount: {
      type: Sequelize.FLOAT
    },
    executed_at: {
      type: Sequelize.DATE
    }
  });
};