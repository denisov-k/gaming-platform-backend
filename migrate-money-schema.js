require('./services/Config').init();
const Storage = require('./services/Storage');

async function migrateMoneySchema() {
  await Storage.db.sequelize.authenticate();
  await Storage.migrateMoneySchema();
  console.log('Money schema migration finished');
  process.exit();
}

migrateMoneySchema().then(() => {});
