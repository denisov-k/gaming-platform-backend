module.exports = (sequelize, Sequelize) => {
  return sequelize.define("games", {
    name: {
      type: Sequelize.STRING
    },
    description: {
      type: Sequelize.STRING
    },
    preview: {
      type: Sequelize.STRING
    }
  });
};
