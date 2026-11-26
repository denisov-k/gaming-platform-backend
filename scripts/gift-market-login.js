// Signs the gift market account in and saves its session to GIFT_MARKET_SESSION
// (see services/GiftMarket). Run once on the server, in a terminal:
//
//   npm run gift_market_login
//
// Asks for the phone number, the code Telegram sends and the cloud password.
// The password is not echoed. The session file gives full access to the
// account: keep it readable by the backend only.

const fs = require('fs');
const path = require('path');
const readline = require('readline');

const Config = require('../services/Config').init();
const { createClient } = require('../services/GiftMarket/client');

function ask(question, hidden = false) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    let muted = false;

    if (hidden) {
      rl._writeToOutput = (text) => {
        if (!muted) rl.output.write(text);
      };
    }

    rl.question(question, (answer) => {
      if (hidden) rl.output.write('\n');
      rl.close();
      resolve(answer.trim());
    });
    muted = hidden;
  });
}

async function main() {
  const settings = Config.giftMarket;

  if (!settings.apiId || !settings.apiHash || !settings.sessionPath) {
    throw new Error('Set TELEGRAM_API_ID, TELEGRAM_API_HASH and GIFT_MARKET_SESSION in .env first');
  }

  fs.mkdirSync(path.dirname(path.resolve(settings.sessionPath)), { recursive: true });

  const tg = await createClient(settings);
  const me = await tg.start({
    phone: () => ask('phone > '),
    code: () => ask('code > '),
    password: () => ask('cloud password (hidden) > ', true),
  });

  const stars = await tg.call({ _: 'payments.getStarsStatus', peer: { _: 'inputPeerSelf' } });
  console.log(`Signed in as ${me.displayName}${me.username ? ` (@${me.username})` : ''}. Stars: ${stars.balance.amount}`);
  console.log(`Session saved to ${path.resolve(settings.sessionPath)}`);

  if (!me.username) {
    console.log('Warning: the account has no username; players need one to send gifts to it.');
  }

  await tg.destroy();
}

main().catch((error) => {
  console.error(error.message || error);
  process.exit(1);
});
