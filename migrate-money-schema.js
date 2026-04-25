require('./services/Config').init();
const Storage = require('./services/Storage');

async function migrateMoneySchema() {
  await Storage.db.sequelize.authenticate();
  const applied = await Storage.migrateMoneySchema();
  console.log(`Money schema migration finished (${applied.length} applied)`);
  process.exit();
}

migrateMoneySchema().then(() => {});
