// Jettons (tokens on TON), here USDT: every owner holds them in a separate
// "jetton wallet" contract, whose address the token's master contract tells.
// A transfer is a message from the owner to its own jetton wallet, with
// some GRAM to pay the jettons' way (TEP-74).
const { Address, beginCell, internal, toNano } = require('@ton/core');

const OP_TRANSFER = 0x0f8a7ea5;
// USDT has 6 decimals.
const USDT_DECIMALS = 6;
// GRAM attached to a transfer for its gas; what is left comes back to
// `responseTo`.
const TRANSFER_GAS = toNano('0.05');

const toUnits = (amount, decimals = USDT_DECIMALS) => BigInt(Math.round(Number(amount) * 10 ** decimals));
const fromUnits = (units, decimals = USDT_DECIMALS) => Number(units) / 10 ** decimals;

// The jetton wallet of `owner` for the token `master` (deterministic: cached).
const walletCache = new Map();
async function walletAddress(client, master, owner) {
  const cacheKey = `${master}:${owner}`;
  if (!walletCache.has(cacheKey)) {
    const result = await client.runMethod(Address.parse(String(master)), 'get_wallet_address', [
      { type: 'slice', cell: beginCell().storeAddress(Address.parse(String(owner))).endCell() },
    ]);
    walletCache.set(cacheKey, result.stack.readAddress());
  }
  return walletCache.get(cacheKey);
}

// The jetton balance of `owner`, in units (0 while its jetton wallet does
// not exist).
async function balanceUnits(client, master, owner) {
  const jettonWallet = await walletAddress(client, master, owner);
  const state = await client.getContractState(jettonWallet);
  if (state.state !== 'active') return 0n;
  const result = await client.runMethod(jettonWallet, 'get_wallet_data');
  return result.stack.readBigNumber();
}

// The message the owner sends to its jetton wallet to move `units` to `to`.
function transferMessage({ jettonWallet, units, to, responseTo, forwardTon = 1n, gas = TRANSFER_GAS }) {
  const body = beginCell()
    .storeUint(OP_TRANSFER, 32)
    .storeUint(0, 64) // query id
    .storeCoins(units)
    .storeAddress(Address.parse(String(to)))
    .storeAddress(Address.parse(String(responseTo)))
    .storeBit(0) // no custom payload
    .storeCoins(forwardTon) // a notice to the recipient
    .storeBit(0) // empty forward payload
    .endCell();
  return internal({ to: jettonWallet, value: gas, bounce: true, body });
}

module.exports = { OP_TRANSFER, USDT_DECIMALS, TRANSFER_GAS, toUnits, fromUnits, walletAddress, balanceUnits, transferMessage };
