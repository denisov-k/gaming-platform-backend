const Config = require('../../services/Config').data['storage'];

class StorageService {
  constructor(config) {
    this.db = require('./db')(config);
    require('./hooks')(this);
  }
  async setup() {
    await this.db.sequelize.sync({ force: false });
    //await this.db.initial();
    /*await this.db.sequelize.sync({ alter: true });

    const isEmpty = !(await this.db.user.count());

    if (isEmpty)
      await this.db.initial();*/
  }
  async reset() {
    await this.db.sequelize.sync({ force: true });
    await this.db.initial();
  }
}

let storage = new StorageService(Config);

module.exports = storage;
