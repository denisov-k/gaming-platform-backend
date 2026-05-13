module.exports = (sequelize, Sequelize) => {
  return sequelize.define("sessions", {
    token: {
      type: Sequelize.STRING,
      allowNull: false,
      unique: true
    },
    expires_at: {
      type: Sequelize.DATE,
      allowNull: false
    }
  });
};
