const Config = require('../../config').data['storage'];

class StorageController {
  constructor(config) {
    this.db = require('./db')(config);
  }
  async setup() {
    await this.db.sequelize.sync({ force: false });
    // this.db.initial();
  }

  user = require('./user')(this)
  transaction = require('./transaction')(this)
  match = require('./match')(this)
  //wallet = require('./wallet')(this)
}

let storage = new StorageController(Config);

module.exports = storage;