const fs = require('fs');
const path = require('path');

const MIGRATIONS_TABLE = 'schema_migrations';
const MIGRATIONS_PATH = path.join(__dirname, 'migrations');

class MigrationService {
  constructor(sequelize) {
    this.sequelize = sequelize;
  }

  async migrate(options = {}) {
    await this.ensureMigrationsTable();

    const migrations = this.loadMigrations();
    const applied = await this.getAppliedMigrationNames();
    const pending = migrations.filter((migration) => !applied.has(migration.name));

    if (options.target) {
      const targetIndex = pending.findIndex((migration) => migration.name === options.target);
      if (targetIndex === -1) {
        const alreadyApplied = migrations.some((migration) => migration.name === options.target && applied.has(migration.name));
        if (alreadyApplied) {
          return [];
        }

        throw new Error(`Migration not found: ${options.target}`);
      }

      return this.applyMigrations(pending.slice(0, targetIndex + 1));
    }

    return this.applyMigrations(pending);
  }

  loadMigrations() {
    return fs.readdirSync(MIGRATIONS_PATH)
      .filter((fileName) => fileName.endsWith('.js'))
      .sort()
      .map((fileName) => require(path.join(MIGRATIONS_PATH, fileName)));
  }

  async ensureMigrationsTable() {
    await this.sequelize.query(`
      CREATE TABLE IF NOT EXISTS "${MIGRATIONS_TABLE}" (
        "name" VARCHAR(255) PRIMARY KEY,
        "applied_at" TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);
  }

  async getAppliedMigrationNames() {
    const [rows] = await this.sequelize.query(
      `SELECT "name" FROM "${MIGRATIONS_TABLE}" ORDER BY "applied_at" ASC;`
    );

    return new Set(rows.map((row) => row.name));
  }

  async applyMigrations(migrations) {
    const appliedNames = [];

    for (const migration of migrations) {
      await migration.up({ sequelize: this.sequelize });
      await this.sequelize.query(
        `INSERT INTO "${MIGRATIONS_TABLE}" ("name") VALUES ($name);`,
        {
          bind: { name: migration.name }
        }
      );
      appliedNames.push(migration.name);
    }

    return appliedNames;
  }
}

module.exports = MigrationService;
