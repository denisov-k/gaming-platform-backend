const { Client } = require('pg');
const Config = require('../../services/Config');

function assertSafeTestDatabase(databaseName) {
  if (!/test/i.test(databaseName)) {
    throw new Error(`Refusing to run tests against non-test database: ${databaseName}`);
  }
}

async function ensureTestDatabase() {
  const config = Config.init();
  const databaseName = config.storage.db;
  assertSafeTestDatabase(databaseName);

  const adminClient = new Client({
    host: config.storage.host,
    port: Number(config.storage.port),
    user: config.storage.user,
    password: config.storage.password,
    database: process.env.TEST_DB_ADMIN_DB || 'postgres',
  });

  await adminClient.connect();

  try {
    const { rows } = await adminClient.query(
      'SELECT 1 FROM pg_database WHERE datname = $1',
      [databaseName]
    );

    if (rows.length === 0) {
      await adminClient.query(`CREATE DATABASE "${databaseName}"`);
    }
  } finally {
    await adminClient.end();
  }
}

module.exports = {
  ensureTestDatabase,
  assertSafeTestDatabase
};
