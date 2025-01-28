module.exports = (sequelize, Sequelize) => {
  return sequelize.define("users", {
    name: {
      type: Sequelize.STRING
    },
    address: {
      type: Sequelize.STRING
    },
    publicKey: {
      type: Sequelize.STRING
    },
    chain: {
      type: Sequelize.INTEGER
    },
    walletStateInit: {
      type: Sequelize.STRING(1000)
    },
  });
};