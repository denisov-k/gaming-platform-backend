const Config = require('./services/Config').init();
const Storage = require('./services/Storage');
const listenWallet = require('./controllers/Wallet');
const TelegramPayments = require('./services/TelegramPayments');
const Audit = require("./services/Audit");
const { createApp } = require('./app');
const app = createApp();

const server = require('http').createServer(app);

const httpPort = normalizePort(Config['http']['port'] || process.env.PORT || '3000');

async function start() {

  await Storage.setup();
  Audit.log('app.storage.ready', null, {
    environment: process.env.NODE_ENV || 'development',
    port: httpPort
  });
  console.log('Postgres connected');

  server.listen(httpPort, function () {
    Audit.log('app.http.started', null, { port: httpPort });
    console.log(`HTTP server started on port ${httpPort}`)
  });

  listenWallet().catch((error) => {
    Audit.log('wallet.listener.crashed', null, { error: error.message || String(error) });
    console.error(error);
  });
  console.log('Transaction processing is activated')

  TelegramPayments.pollUpdates().catch((error) => {
    Audit.log('telegram.invoice.listener.crashed', null, { error: error.message || String(error) });
    console.error(error);
  });
  console.log('Telegram invoice processing is activated');
}

start().catch((error) => {
  Audit.log('app.start.failed', null, { error: error.message || String(error) });
  console.error(error);
  process.exit(1);
});

function normalizePort(val) {
  let port = parseInt(val, 10);

  if (isNaN(port)) {
    // named pipe
    return val;
  }

  if (port >= 0) {
    // port number
    return port;
  }

  return false;
}
