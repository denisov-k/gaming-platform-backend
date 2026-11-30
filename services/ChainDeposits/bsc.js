// BNB Smart Chain (BEP20 USDT) for services/ChainDeposits: the players'
// addresses are derived from one extended public key (xpub at
// m/44'/60'/0'/0, child = the player's id), and incoming USDT is found in
// the Transfer events of the USDT contract filtered by those addresses.
const { ethers } = require('ethers');

const TRANSFER = ethers.id('Transfer(address,address,uint256)');
// Addresses per log query: a filter of OR-ed topics; providers cap its size.
const ADDRESSES_PER_QUERY = 50;

class BscNetwork {
  constructor(settings) {
    this.settings = settings;
    this.provider = null;
    this.root = null;
  }

  get name() {
    return 'bsc';
  }

  configured() {
    return Boolean(this.settings.xpub && this.settings.rpcUrl && this.settings.usdtContract);
  }

  rpc() {
    if (!this.provider) {
      this.provider = new ethers.JsonRpcProvider(this.settings.rpcUrl, 56, { staticNetwork: true, batchMaxCount: 1 });
    }
    return this.provider;
  }

  // The address of child `index` (lowercase).
  addressAt(index) {
    if (!Number.isInteger(index) || index < 0 || index >= 2 ** 31) throw new Error('Invalid derivation index');
    if (!this.root) this.root = ethers.HDNodeWallet.fromExtendedKey(this.settings.xpub);
    return this.root.deriveChild(index).address.toLowerCase();
  }

  async head() {
    return this.rpc().getBlockNumber();
  }

  // USDT received by `addresses` in blocks [from, to]:
  // [{ txHash, logIndex, to, amount, block }]
  async transfers(from, to, addresses) {
    const found = [];
    for (let i = 0; i < addresses.length; i += ADDRESSES_PER_QUERY) {
      const recipients = addresses.slice(i, i + ADDRESSES_PER_QUERY).map((address) => ethers.zeroPadValue(address, 32));
      const logs = await this.rpc().getLogs({
        address: this.settings.usdtContract,
        fromBlock: from,
        toBlock: to,
        topics: [TRANSFER, null, recipients],
      });
      for (const log of logs) {
        found.push({
          txHash: log.transactionHash.toLowerCase(),
          logIndex: log.index,
          to: ethers.getAddress(ethers.dataSlice(log.topics[2], 12)).toLowerCase(),
          amount: Number(ethers.formatUnits(log.data, this.settings.usdtDecimals)),
          block: log.blockNumber,
        });
      }
    }
    return found;
  }
}

// The xpub to put in BSC_DEPOSIT_XPUB for a mnemonic (the mnemonic itself is
// kept apart, for collecting the money later).
function xpubFromMnemonic(mnemonic) {
  return ethers.HDNodeWallet.fromPhrase(String(mnemonic).trim(), undefined, "m/44'/60'/0'/0").neuter().extendedKey;
}

module.exports = { BscNetwork, xpubFromMnemonic, TRANSFER };
