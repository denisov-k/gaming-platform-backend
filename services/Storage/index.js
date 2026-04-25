const Config = require('../../services/Config').data['storage'];

class StorageService {
  constructor(config) {
    this.config = config;
    this.db = require('./db')(config);
    this.migrations = new (require('./migration-service'))(this.db.sequelize);
    require('./hooks')(this);
  }
  async setup() {
    await this.db.sequelize.authenticate();

    if (this.config.runMigrations) {
      await this.migrate();
    }

    if (this.config.autoSync) {
      await this.syncSchema({ force: this.config.syncForce });
    }

    if (this.config.runSeeds) {
      await this.seed();
    }
  }
  async reset() {
    await this.syncSchema({ force: true });
    await this.seed({ force: true });
  }
  async syncSchema(options = {}) {
    await this.db.sequelize.sync({
      force: Boolean(options.force)
    });
  }
  async seed(options = {}) {
    await this.db.initial({
      force: Boolean(options.force)
    });
  }
  async migrate(options = {}) {
    return this.migrations.migrate(options);
  }
  async migrateMoneySchema() {
    return this.migrate({ target: '001_money-columns' });
  }
}
 
let storage = new StorageService(Config);

module.exports = storage;
