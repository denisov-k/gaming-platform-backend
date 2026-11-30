// The platform's TON wallet (the treasury): where TON deposits arrive, what
// TON withdrawals and Stars purchases (services/StarsTreasury) are paid from.
//
// The same 24 words give a different address for each wallet version, so the
// version is a setting (TON_WALLET_VERSION): "v3r2" (the original), "v4"
// (v4r2, older TON Space wallets) or "v5r1" (W5: Fragment API requires it;
// newer TON Space wallets are W5). After a switch the old address keeps
// being watched for a while (TON_LEGACY_WALLET_VERSIONS) so that deposits sent
// to it are not lost; moving the money over is done by hand.
const { mnemonicToWalletKey } = require('@ton/crypto');
const { WalletContractV3R2, WalletContractV4, WalletContractV5R1, SendMode } = require('@ton/ton');

const Config = require('../Config');

const VERSIONS = ['v3r2', 'v4', 'v5r1'];
// Other spellings of the same versions.
const ALIASES = { v4r2: 'v4', w5: 'v5r1', v5: 'v5r1' };

function tonConfig() {
  return Config.data.ton;
}

function normalizeVersion(value) {
  const version = String(value || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  const known = ALIASES[version] || version;
  return VERSIONS.includes(known) ? known : 'v3r2';
}

// The wallet contract of `version` for a public key, on the configured network.
function buildWallet(version, publicKey) {
  if (version === 'v5r1') {
    return WalletContractV5R1.create({
      publicKey,
      walletId: {
        networkGlobalId: tonConfig().network === 'mainnet' ? -239 : -3,
        context: { workchain: 0, walletVersion: 'v5r1', subwalletNumber: 0 },
      },
    });
  }
  if (version === 'v4') return WalletContractV4.create({ publicKey, workchain: 0 });
  return WalletContractV3R2.create({ publicKey, workchain: 0 });
}

const keyCache = new Map();

// The key pair of 24 words (cached).
async function keyOf(mnemonic) {
  const words = String(mnemonic || '').trim();
  if (!keyCache.has(words)) keyCache.set(words, await mnemonicToWalletKey(words.split(/\s+/)));
  return keyCache.get(words);
}

const key = () => keyOf(tonConfig().mnemonic);

module.exports = {
  VERSIONS,

  version() {
    return normalizeVersion(tonConfig().walletVersion);
  },

  // The current wallet: { version, wallet, key }.
  async open() {
    const version = this.version();
    const pair = await key();
    return { version, wallet: buildWallet(version, pair.publicKey), key: pair };
  },

  async address() {
    const { wallet } = await this.open();
    return wallet.address.toString();
  },

  // Addresses still watched for deposits: the current one first, then the
  // earlier versions listed in the settings.
  async watchedAddresses() {
    const pair = await key();
    const current = this.version();
    const legacy = [...new Set(
      String(tonConfig().legacyWalletVersions || '')
        .split(',')
        .map((value) => value.trim().toLowerCase())
        .filter((value) => VERSIONS.includes(value) && value !== current)
    )];
    return [current, ...legacy].map((version) => ({ version, address: buildWallet(version, pair.publicKey).address.toString() }));
  },

  // A client of the TON network: toncenter's JSON-RPC of the configured
  // network (TON_RPC_ENDPOINT to override, TONCENTER_API_KEY for higher
  // limits). The public endpoint list of ton-access stopped answering.
  client() {
    const { TonClient } = require('@ton/ton');
    const config = tonConfig();
    const endpoint = config.rpcEndpoint
      || (config.network === 'mainnet' ? 'https://toncenter.com/api/v2/jsonRPC' : 'https://testnet.toncenter.com/api/v2/jsonRPC');
    return new TonClient({ endpoint, ...(config.apiKey ? { apiKey: config.apiKey } : {}) });
  },

  // Runs a network call again when toncenter answers 429 (about one request
  // a second without an API key, shared with the deposit listener).
  async withRetry(call, attempts = 5) {
    for (let attempt = 1; ; attempt += 1) {
      try {
        return await call();
      } catch (error) {
        const status = error.response?.status ?? error.status;
        if (status !== 429 || attempt >= attempts) throw error;
        await new Promise((resolve) => setTimeout(resolve, 1200 * attempt));
      }
    }
  },

  // Fees from the wallet's balance, separately from the amounts sent; a
  // failing message does not stop the others.
  sendMode() {
    return SendMode.PAY_GAS_SEPARATELY + SendMode.IGNORE_ERRORS;
  },

  // Another wallet of ours from its own words (e.g. the wallet Stars are
  // paid from, services/StarsTreasury): { version, wallet, key }.
  async fromMnemonic(mnemonic, version) {
    const pair = await keyOf(mnemonic);
    const normalized = normalizeVersion(version);
    return { version: normalized, wallet: buildWallet(normalized, pair.publicKey), key: pair };
  },

  // Signs and sends messages from one of our wallets ({ wallet, key }) and
  // waits until the wallet's seqno moves on (the transfer is in a block).
  // An error thrown after the send carries mayHaveBeenSent: never send
  // again blindly.
  async send({ wallet, key: pair }, messages, { timeoutMs = 90_000 } = {}) {
    const client = this.client();
    const contract = client.open(wallet);
    const seqno = await this.withRetry(() => contract.getSeqno());
    try {
      // A wallet not deployed yet gets its code with this first message.
      await this.withRetry(() => contract.sendTransfer({ seqno, secretKey: pair.secretKey, sendMode: this.sendMode(), messages }));
    } catch (error) {
      error.mayHaveBeenSent = true;
      throw error;
    }

    const deadline = Date.now() + timeoutMs;
    for (;;) {
      await new Promise((resolve) => setTimeout(resolve, 2500));
      const current = await this.withRetry(() => contract.getSeqno()).catch(() => seqno);
      if (current > seqno) return { seqno };
      if (Date.now() > deadline) {
        const error = new Error('The transfer was not confirmed in time');
        error.mayHaveBeenSent = true;
        throw error;
      }
    }
  },

  normalizeVersion,
  buildWallet,
  keyOf,
};
