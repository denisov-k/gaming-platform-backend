require('./services/Config').init();
const Storage = require('./services/Storage');

async function seed() {
  await Storage.seed({ force: false });
  console.log('DB seed finished');
  process.exit();
}

seed().then(() => {});
