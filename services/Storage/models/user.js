module.exports = (sequelize, Sequelize) => {
  return sequelize.define("users", {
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
    referral_id: {
      type: Sequelize.INTEGER
    },
    is_admin: {
      type: Sequelize.BOOLEAN
    },
    balance: {
      type: Sequelize.FLOAT
    },
    wallet_id: {
      type: Sequelize.STRING
    }
  });
};