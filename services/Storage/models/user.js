module.exports = (sequelize, Sequelize) => {
  return sequelize.define("users", {
    first_name: {
      type: Sequelize.STRING
    },
    last_name: {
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
  });
};