require('./services/Config').init();
const Storage = require('./services/Storage');

async function sync() {
  await Storage.syncSchema({ force: false });
  console.log('DB schema sync finished');
  process.exit();
}

sync().then(() => {});
