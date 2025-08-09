const Config = require('../../services/Config').data['storage'];

class StorageService {
  constructor(config) {
    this.db = require('./db')(config);
    require('./hooks')(this);
  }
  async setup() {
    await this.db.sequelize.sync({ force: false });
   // await this.db.initial();
  }
}

let storage = new StorageService(Config);

module.exports = storage;
