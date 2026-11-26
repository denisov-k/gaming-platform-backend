// Small key/value store for state that background workers must keep across
// restarts, such as the TON wallet listener cursor.
module.exports = (sequelize, Sequelize) => {
  return sequelize.define("app_states", {
    key: {
      type: Sequelize.STRING,
      primaryKey: true,
      allowNull: false
    },
    value: {
      type: Sequelize.JSONB,
      allowNull: false,
      defaultValue: {}
    }
  });
};
