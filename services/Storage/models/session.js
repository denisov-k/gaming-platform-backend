module.exports = (sequelize, Sequelize) => {
  return sequelize.define("sessions", {
    token: {
      type: Sequelize.STRING
    },
    expires_at: {
      type: Sequelize.DATE
    }
  });
};