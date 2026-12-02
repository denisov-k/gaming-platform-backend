const { createMoneyColumn } = require("./helpers");

module.exports = (sequelize, Sequelize) => {
  return sequelize.define("tasks", {
    name: {
      type: Sequelize.STRING,
      allowNull: false
    },
    link: {
      type: Sequelize.STRING,
      allowNull: false
    },
    reward: createMoneyColumn('reward', Sequelize),
    type: {
      type: Sequelize.ENUM('telegram', 'instagram', 'x', 'youtube', 'bot_messages'),
      allowNull: false,
    }
  });
};
