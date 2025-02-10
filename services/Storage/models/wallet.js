module.exports = (sequelize, Sequelize) => {
  return sequelize.define("wallets", {
    address: {
      type: Sequelize.STRING
    },
    chain: {
      type: Sequelize.SMALLINT
    },
    publicKey: {
      type: Sequelize.STRING
    },
    walletStateInit: {
      type: Sequelize.STRING(2048),
    }
  });
};