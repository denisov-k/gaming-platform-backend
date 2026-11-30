// Prints the addresses the configured words give for each wallet version,
// to find the version of an existing wallet (e.g. a TON Space): the one
// whose address matches is the TON_WALLET_VERSION to set. Never prints the
// words themselves.
//
//   node scripts/ton-wallet-address.js
const Config = require('../services/Config');

Config.init();
const TonTreasury = require('../services/TonTreasury');

async function show(label, mnemonic, current) {
  if (!String(mnemonic || '').trim()) {
    console.log(`${label}: not set`);
    return;
  }
  console.log(`${label}:`);
  for (const version of TonTreasury.VERSIONS) {
    const { wallet } = await TonTreasury.fromMnemonic(mnemonic, version);
    const mark = version === current ? '  <- configured' : '';
    console.log(`  ${version.padEnd(5)} ${wallet.address.toString({ bounceable: false })}  (${wallet.address.toString()})${mark}`);
  }
}

(async () => {
  const data = Config.data;
  await show('Treasury (TON_MNEMONIC)', data.ton.mnemonic, TonTreasury.version());
  const payer = data.starsTreasury.starsApi;
  await show('Stars payment wallet (STARS_PAYMENT_WALLET_MNEMONIC)', payer.walletMnemonic, TonTreasury.normalizeVersion(payer.walletVersion));
})().catch((error) => {
  console.error(error.message);
  process.exit(1);
});
