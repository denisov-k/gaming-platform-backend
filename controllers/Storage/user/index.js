module.exports = context => {
  return {
    async insert(document) {
      return context.db.user.create(document);
    },
    getOne(id) {
      return context.db.user.findOne({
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

      let result = await context.db.user.findAll({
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
    delete(id) {
      return context.db.user.destroy({
        where: {
          id: id,
        },
      });
    },
    deleteAll() {
      return context.db.user.destroy({ truncate: { cascade: true } });
    }
  };
};
