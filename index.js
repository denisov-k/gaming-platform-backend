const Config = require('./services/Config').init();
const Storage = require('./services/Storage');
const TelegramPayments = require('./services/TelegramPayments');
const CryptoBotPayments = require('./services/CryptoBotPayments');
const startWalletListener = require('./controllers/Wallet');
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

  TelegramPayments.pollUpdates().catch((error) => {
    Audit.log('telegram.invoice.listener.crashed', null, { error: error.message || String(error) });
    console.error(error);
  });
  console.log('Telegram invoice processing is activated');

  CryptoBotPayments.pollInvoices().catch((error) => {
    Audit.log('cryptobot.listener.crashed', null, { error: error.message || String(error) });
    console.error(error);
  });

  startWalletListener().catch((error) => {
    Audit.log('wallet.listener.crashed', null, { error: error.message || String(error) });
    console.error(error);
  });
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
