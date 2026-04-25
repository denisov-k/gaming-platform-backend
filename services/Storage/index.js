const Config = require('../../services/Config').data['storage'];

class StorageService {
  constructor(config) {
    this.config = config;
    this.db = require('./db')(config);
    require('./hooks')(this);
  }
  async setup() {
    await this.db.sequelize.authenticate();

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
  async migrateMoneySchema() {
    const queryInterface = this.db.sequelize.getQueryInterface();
    const transaction = await this.db.sequelize.transaction();

    try {
      const tables = await queryInterface.showAllTables({ transaction });
      const existingTables = new Set(tables.map(normalizeTableName));

      if (existingTables.has('users')) {
        await queryInterface.sequelize.query(
          'UPDATE "users" SET "balance" = 0 WHERE "balance" IS NULL; UPDATE "users" SET "unclaimed_balance" = 0 WHERE "unclaimed_balance" IS NULL;',
          { transaction }
        );

        await migrateDecimalColumn(queryInterface, 'users', 'balance', transaction);
        await migrateDecimalColumn(queryInterface, 'users', 'unclaimed_balance', transaction);
      }

      if (existingTables.has('transactions')) {
        await queryInterface.sequelize.query(
          'UPDATE "transactions" SET "amount" = 0 WHERE "amount" IS NULL; UPDATE "transactions" SET "reason_data" = \'{}\'::jsonb WHERE "reason_data" IS NULL;',
          { transaction }
        );

        await migrateDecimalColumn(queryInterface, 'transactions', 'amount', transaction);
        await queryInterface.sequelize.query(
          'ALTER TABLE "transactions" ALTER COLUMN "reason_data" SET DEFAULT \'{}\'::jsonb;',
          { transaction }
        );
        await queryInterface.sequelize.query(
          'ALTER TABLE "transactions" ALTER COLUMN "reason_data" SET NOT NULL;',
          { transaction }
        );
      }

      if (existingTables.has('tasks')) {
        await queryInterface.sequelize.query(
          'UPDATE "tasks" SET "reward" = 0 WHERE "reward" IS NULL;',
          { transaction }
        );

        await migrateDecimalColumn(queryInterface, 'tasks', 'reward', transaction);
      }

      await transaction.commit();
    } catch (error) {
      await transaction.rollback();
      throw error;
    }
  }
}

function normalizeTableName(table) {
  if (typeof table === 'string') {
    return table.replace(/^"+|"+$/g, '');
  }

  if (table && typeof table.tableName === 'string') {
    return table.tableName.replace(/^"+|"+$/g, '');
  }

  return String(table);
}

async function migrateDecimalColumn(queryInterface, tableName, columnName, transaction) {
  await queryInterface.sequelize.query(
    `ALTER TABLE "${tableName}" ALTER COLUMN "${columnName}" DROP DEFAULT;`,
    { transaction }
  );
  await queryInterface.sequelize.query(
    `ALTER TABLE "${tableName}" ALTER COLUMN "${columnName}" TYPE DECIMAL(18,2) USING ROUND(COALESCE("${columnName}", 0)::numeric, 2);`,
    { transaction }
  );
  await queryInterface.sequelize.query(
    `ALTER TABLE "${tableName}" ALTER COLUMN "${columnName}" SET DEFAULT 0.00;`,
    { transaction }
  );
  await queryInterface.sequelize.query(
    `ALTER TABLE "${tableName}" ALTER COLUMN "${columnName}" SET NOT NULL;`,
    { transaction }
  );
}
 
let storage = new StorageService(Config);

module.exports = storage;
