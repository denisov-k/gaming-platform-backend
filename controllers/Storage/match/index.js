const { Op } = require("sequelize");

module.exports = context => {
  return {
    async insert(document) {
      return context.db.match.create(document);
    },
    getOne(id) {
      return context.db.match.findOne({
        where: {
          id: id,
        },
      }).then(result => {
        return {
          id: result.id,
          name: result.name,
          createdAt: result.createdAt,
          updatedAt: result.updatedAt,
        }
      });
    },
    async getMany(size = 100) {

      let result = await context.db.match.findAll({
        limit: size,
      });

      return result.map(result => {
        return {
          id: result.id,
          name: result.name,
          createdAt: result.createdAt,
          updatedAt: result.updatedAt,
        }
      });
    },
    async getAllByUserId(userId) {
      return await context.db.match.findAll({
        where: {
          [Op.or]: [
            {
              player_1:
                {
                  [Op.eq]: userId
                }
            },
            {
              player_2:
                {
                  [Op.eq]: userId
                }
            }
          ]
        }
      });
    },
    async getTotal(userId) {

      let matches = await this.getAllByUserId(userId);

      return matches.length;
    },
    delete(id) {
      return context.db.match.destroy({
        where: {
          id: id,
        },
      });
    },
    deleteAll() {
      return context.db.match.destroy({ truncate: { cascade: true } });
    }
  };
};
