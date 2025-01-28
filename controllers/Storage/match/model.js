module.exports = (sequelize, Sequelize) => {
  return sequelize.define("matches", {
    player_1: {
      type: Sequelize.INTEGER
    },
    player_2: {
      type: Sequelize.INTEGER
    },
    result: {
      type: Sequelize.STRING
    }
  });
};