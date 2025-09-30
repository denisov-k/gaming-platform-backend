module.exports = (sequelize, Sequelize) => {
  return sequelize.define("tasks", {
    name: {
      type: Sequelize.STRING
    },
    link: {
      type: Sequelize.STRING
    },
    reward: {
      type: Sequelize.INTEGER
    },
    type: {
      type: Sequelize.ENUM('telegram', 'instagram', 'x', 'youtube'),
      allowNull: false,
    }
  });
};
