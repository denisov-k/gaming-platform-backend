module.exports = (sequelize, Sequelize) => {
  return sequelize.define("transactions", {
    type: {
      type: Sequelize.STRING
    },
    amount: {
      type: Sequelize.INTEGER
    }
  });
};