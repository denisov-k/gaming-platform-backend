require('./services/Config').init();
const Storage = require('./services/Storage');

async function migrate() {
  await Storage.db.sequelize.authenticate();
  const applied = await Storage.migrate();
  console.log(`DB migrations finished (${applied.length} applied)`);
  process.exit();
}

migrate().then(() => {});
