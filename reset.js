require('./services/Config').init();
const Storage = require('./services/Storage');

async function reset() {

  await Storage.reset();
  console.log('DB reset finish');
  process.exit()
}

reset().then(() => {});
