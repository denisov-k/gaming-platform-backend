module.exports = (sequelize, Sequelize) => {
  return sequelize.define("wallets", {
    address: {
      type: Sequelize.STRING,
      allowNull: false,
      unique: true
    },
    chain: {
      type: Sequelize.SMALLINT,
      allowNull: false
    },
    publicKey: {
      type: Sequelize.STRING,
      allowNull: false
    },
    walletStateInit: {
      type: Sequelize.STRING(2048),
      allowNull: false
    }
  });
};
