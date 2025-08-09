module.exports = (sequelize, Sequelize) => {
  return sequelize.define("referrerLink", {
    activations: {
      type: Sequelize.INTEGER,
      defaultValue: 0
    },
    reusable: {
      type: Sequelize.BOOLEAN,
      defaultValue: false
    },
    rakeback: {
      type: Sequelize.INTEGER,
      defaultValue: 0
    },
    commission: {
      type: Sequelize.INTEGER,
      defaultValue: 0
    },
    type: {
      type: Sequelize.ENUM('agent', 'player'),
      allowNull: false,
      defaultValue: 'player',
    }
  });
};
