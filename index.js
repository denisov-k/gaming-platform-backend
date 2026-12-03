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

  // Gift deposits and withdrawals through Telegram's market, when the market
  // account is set up (see npm run gift_market_login).
  require('./services/GiftMarket').start().then((started) => {
    if (started) console.log('Gift market account is connected');
  }).catch((error) => {
    Audit.log('gift_market.start.failed', null, { error: error.message || String(error) });
    console.error(error);
  });

  // USDT paid straight to players' own addresses (services/ChainDeposits).
  if (require('./services/ChainDeposits').start()) console.log('On-chain USDT deposits are watched');

  // The weekly prize draw for inviting friends (services/Raffle).
  if (require('./services/Raffle').start()) console.log('Weekly prize draw is scheduled');
  // Messages from the bot: the hourly check for idle balances (services/Notifier).
  require('./services/Notifier').start();
  // A share of friends' bets for the players who invited them.
  if (require('./services/ReferralRewards').start()) console.log('Referral rewards are credited');
  // Sign-ups and deposits of players an ad brought, reported to the ad network.
  if (require('./services/AdConversions').start()) console.log('Ad conversions are reported to AdsGram');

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
