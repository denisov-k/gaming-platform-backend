// USDT sent straight from an exchange to the player's permanent address.
//
//   address   one per player and network, made once and kept
//             (deposit_addresses). Who makes it depends on the network:
//               bsc   our own addresses, derived from our key (./bsc.js);
//                     a watcher reads the chain
//               tron  CCPayment's permanent addresses (./ccpayment.js);
//                     CCPayment collects the money, announces each payment
//                     by webhook, and a poller reads its list as a backup
//   credit    every payment is recorded once (chain_deposits) and credited
//             as 1 USDT = 1 $ of balance; smaller ones wait on the address
//             until together they reach the minimum
//
// Collecting the money from our own BSC addresses (gas, sweeping) is a
// separate step, not done here yet.
const Config = require('../Config');
const Storage = require('../Storage');
const Audit = require('../Audit');
const AppError = require('../HttpError');
const { BscNetwork } = require('./bsc');
const { CCPaymentClient } = require('./ccpayment');

const DepositAddress = Storage.db.depositAddress;
const ChainDeposit = Storage.db.chainDeposit;
const AppState = Storage.db.appState;
const sequelize = Storage.db.sequelize;

// In the cashier's order: TRON first, where most exchange users hold USDT.
const NETWORKS = {
  tron: { provider: 'ccpayment', label: 'TRC20', token: 'USDT', title: 'TRON' },
  bsc: { provider: 'own', label: 'BEP20', token: 'USDT', title: 'BNB Smart Chain' },
};
const REASON = 'deposit_chain';
// CCPayment needs a reference of at least 3 characters. One CCPayment app
// may serve several installations (production and a developer's machine):
// each has its own prefix, so player 2 here and player 2 there never share
// an address, and a payment is only credited where its prefix belongs.
const referencePrefix = () => settings().ccpayment.referencePrefix || 'user-';
const referenceOf = (userId) => `${referencePrefix()}${userId}`;
const userOfReference = (reference) => {
  const text = String(reference || '');
  const prefix = referencePrefix();
  if (!text.startsWith(prefix)) return null;
  const id = text.slice(prefix.length);
  return /^\d+$/.test(id) ? Number(id) : null;
};

function settings() {
  return Config.data.chainDeposits;
}

class ChainDepositsService {
  constructor() {
    this.networks = {};
    this.ccpaymentClient = null;
    this.timer = null;
    this.scanning = false;
  }

  network(name) {
    if (name !== 'bsc') return null;
    if (!this.networks.bsc) this.networks.bsc = new BscNetwork(settings().bsc);
    return this.networks.bsc;
  }

  ccpayment() {
    if (!this.ccpaymentClient) this.ccpaymentClient = new CCPaymentClient(settings().ccpayment);
    return this.ccpaymentClient;
  }

  available(name) {
    const s = settings();
    if (!s.enabled || !NETWORKS[name] || !s[name]?.enabled) return false;
    if (NETWORKS[name].provider === 'ccpayment') return this.ccpayment().configured();
    return Boolean(this.network(name)?.configured());
  }

  // The least a payment on `name` may be: ours, or the provider's if higher.
  async minimum(name) {
    return (await this.minimums(name)).minimum;
  }

  // Ours and the provider's minimum. Payments below ours wait and add up;
  // below the provider's (CCPayment's own) they are not credited to us at
  // all. Unknown provider minimum: assumed to be the binding one.
  async minimums(name) {
    const ours = settings().minUsdt;
    if (NETWORKS[name]?.provider !== 'ccpayment') return { minimum: ours, providerBinding: false };
    const coin = await this.ccpayment().coinOn('USDT', settings().tron.chain).catch(() => null);
    const provider = coin ? coin.minimum : Infinity;
    return { minimum: Math.max(ours, coin?.minimum || 0), providerBinding: provider >= ours };
  }

  // What the cashier shows: the networks a player can pay in.
  options() {
    const s = settings();
    return {
      min_usdt: s.minUsdt,
      networks: Object.entries(NETWORKS).map(([name, info]) => ({
        network: name,
        token: info.token,
        label: info.label,
        title: info.title,
        available: this.available(name),
        // Switched on but not set up yet: shown, without an address.
        coming_soon: Boolean(s.showComingSoon && s.enabled && s[name]?.enabled && !this.available(name)),
        confirmations: name === 'bsc' ? s.bsc.confirmations : null,
      })),
    };
  }

  // The player's address in `name`, made on first request.
  async addressFor(userId, name) {
    if (!NETWORKS[name] || !this.available(name)) {
      throw AppError.conflict('Deposits in this network are not available');
    }

    let row = await DepositAddress.findOne({ where: { user_id: userId, network: name } });
    if (!row) {
      const info = NETWORKS[name];
      let defaults;
      if (info.provider === 'ccpayment') {
        const reference = referenceOf(userId);
        const { address } = await this.ccpayment().depositAddress(reference, settings().tron.chain);
        if (!address) throw AppError.serviceUnavailable('The deposit address could not be made right now');
        defaults = { provider: 'ccpayment', address, external_id: reference };
      } else {
        defaults = { provider: 'own', address: this.network(name).addressAt(Number(userId)), derivation_index: Number(userId) };
      }
      [row] = await DepositAddress.findOrCreate({ where: { user_id: userId, network: name }, defaults });
      Audit.log('chain_deposit.address_created', null, { userId, network: name, provider: defaults.provider });
    }

    const info = NETWORKS[name];
    const { minimum, providerBinding } = await this.minimums(name);
    return {
      network: name,
      token: info.token,
      label: info.label,
      title: info.title,
      address: row.address,
      min_usdt: minimum,
      confirmations: name === 'bsc' ? settings().bsc.confirmations : null,
      // The minimum shown is the provider's: below it a payment is lost, not
      // just kept until more arrives.
      below_min_lost: providerBinding,
    };
  }

  start() {
    if (!settings().enabled || this.timer) return false;
    const tick = async () => {
      if (this.available('bsc')) {
        try {
          // Catches up in steps of `blockRange` until it reaches the head.
          for (let step = 0; step < 20; step += 1) {
            const progress = await this.scan('bsc');
            if (!progress.more) break;
          }
        } catch (error) {
          // The public node is several servers: one may be a few blocks
          // behind the one that named the head. The cursor has not moved,
          // so the next tick reads the same blocks again.
          if (!/beyond current head/i.test(error?.message || '')) {
            Audit.log('chain_deposit.scan_failed', null, { network: 'bsc', error: error.message || String(error) });
          }
        }
      }
      if (this.available('tron')) {
        await this.pollCCPayment().catch((error) => {
          Audit.log('chain_deposit.poll_failed', null, { network: 'tron', error: error.message || String(error) });
        });
      }
    };
    this.timer = setInterval(() => void tick(), settings().pollMs);
    this.timer.unref?.();
    void tick();
    return true;
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  // One step of the BSC watcher: { from, to, found, more }.
  async scan(name) {
    if (this.scanning) return { more: false };
    this.scanning = true;
    try {
      const net = this.network(name);
      const s = settings()[name];
      const key = `chain_deposits.${name}.cursor`;
      const head = await net.head();
      const safe = head - s.confirmations;
      const saved = (await AppState.findByPk(key))?.value?.block;
      const cursor = Number.isInteger(saved) ? saved : (s.startBlock > 0 ? s.startBlock - 1 : safe - 200);

      if (safe <= cursor) return { from: cursor + 1, to: cursor, found: 0, more: false };
      const to = Math.min(safe, cursor + s.blockRange);

      const rows = await DepositAddress.findAll({ where: { network: name }, attributes: ['address', 'user_id'] });
      const owners = new Map(rows.map((row) => [row.address.toLowerCase(), row.user_id]));
      const transfers = owners.size ? await net.transfers(cursor + 1, to, [...owners.keys()]) : [];

      for (const transfer of transfers) {
        const userId = owners.get(transfer.to);
        if (userId) await this.record(name, 'own', transfer, userId);
      }

      await AppState.upsert({ key, value: { block: to, at: new Date().toISOString() } });
      return { from: cursor + 1, to, found: transfers.length, more: to < safe };
    } finally {
      this.scanning = false;
    }
  }

  // A CCPayment webhook. Only a trigger: the payment is read back from
  // CCPayment before anything is credited. Returns what happened.
  async handleCCPaymentWebhook(body) {
    if (body?.type === 'DirectDeposit' && body.msg?.recordId) {
      return this.applyCCPaymentRecord(await this.ccpayment().depositRecord(body.msg.recordId));
    }
    // A deposit address flagged as risky: released, and forgotten here so the
    // player gets a new one.
    if (body?.address && body.riskAt) {
      const row = await DepositAddress.findOne({ where: { provider: 'ccpayment', address: body.address } });
      if (row) {
        await this.ccpayment().unbindAddress(settings().tron.chain, row.address).catch(() => undefined);
        await row.destroy();
      }
      Audit.log('chain_deposit.address_risky', null, { network: 'tron', userId: row?.user_id ?? null, address: body.address });
      return 'address_released';
    }
    return 'ignored';
  }

  // A payment as CCPayment recorded it: credited when confirmed and not
  // flagged; a flagged one is kept aside for a manual decision.
  async applyCCPaymentRecord(record) {
    if (!record) return 'unknown';
    if (String(record.coinSymbol || '').toUpperCase() !== 'USDT' || record.chain !== settings().tron.chain) return 'ignored';
    if (record.status !== 'Success') return 'pending';
    const userId = userOfReference(record.referenceId);
    if (!userId) return 'ignored';

    const transfer = {
      txHash: `ccpayment:${record.recordId}`,
      logIndex: 0,
      to: record.toAddress,
      amount: Number(record.amount),
      block: null,
    };
    if (record.isFlaggedAsRisky) {
      const [, created] = await ChainDeposit.findOrCreate({
        where: { network: 'tron', tx_hash: transfer.txHash, log_index: 0 },
        defaults: { provider: 'ccpayment', address: transfer.to, user_id: userId, token: 'USDT', amount: transfer.amount, status: 'risky' },
      });
      if (created) Audit.log('chain_deposit.risky', null, { network: 'tron', userId, amount: transfer.amount, recordId: record.recordId, txId: record.txId });
      return 'risky';
    }
    await this.record('tron', 'ccpayment', transfer, userId);
    return 'recorded';
  }

  // The backup for lost webhooks: CCPayment's list of payments since the
  // last look.
  async pollCCPayment() {
    const key = 'chain_deposits.tron.ccpayment_since';
    const saved = (await AppState.findByPk(key))?.value?.at;
    // A day back on the first run; later a little overlap.
    const startAt = Math.floor((saved ? saved - 600_000 : Date.now() - 86_400_000) / 1000);
    const started = Date.now();
    let nextId = null;
    for (let page = 0; page < 20; page += 1) {
      const { records, nextId: next } = await this.ccpayment().depositRecords({ chain: settings().tron.chain, startAt, nextId });
      for (const record of records) await this.applyCCPaymentRecord(record);
      if (!next || !records.length) break;
      nextId = next;
    }
    await AppState.upsert({ key, value: { at: started } });
  }

  // A confirmed payment to a player's address: recorded once, then credited.
  async record(network, provider, transfer, userId) {
    const [, created] = await ChainDeposit.findOrCreate({
      where: { network, tx_hash: transfer.txHash, log_index: transfer.logIndex },
      defaults: {
        provider,
        address: transfer.to,
        user_id: userId,
        token: 'USDT',
        amount: transfer.amount,
        block_number: transfer.block,
        status: 'pending',
      },
    });
    if (created) {
      Audit.log('chain_deposit.seen', null, { network, userId, amount: transfer.amount, txHash: transfer.txHash });
    }
    return this.creditPending(userId, network);
  }

  // Credits what is waiting on the player's address once it reaches the
  // minimum. Returns the balance entry, or null.
  async creditPending(userId, network) {
    const Transactions = require('../../controllers/Transactions');
    const minimum = await this.minimum(network);
    const result = await sequelize.transaction(async (t) => {
      await Transactions.lockUser(userId, t);
      const pending = await ChainDeposit.findAll({
        where: { user_id: userId, network, status: 'pending' },
        transaction: t,
        lock: t.LOCK.UPDATE,
      });
      const total = pending.reduce((sum, row) => sum + Number(row.amount), 0);
      if (!pending.length || total + 1e-9 < minimum) return null;

      const unitUsd = Number(Config.data.pricing.balanceUnitUsdRate || 1);
      const credit = Math.floor((total / unitUsd) * 100 + 1e-9) / 100;
      const entry = await Transactions.increase(userId, credit, REASON, {
        source: 'chain',
        network,
        provider: NETWORKS[network].provider,
        token: 'USDT',
        usdt_amount: Math.round(total * 1e6) / 1e6,
        deposit_ids: pending.map((row) => row.id),
        tx_hashes: pending.map((row) => row.tx_hash),
      }, true, t);
      await ChainDeposit.update(
        { status: 'credited', transaction_id: entry.transaction.id },
        { where: { id: pending.map((row) => row.id) }, transaction: t }
      );
      return { credit, usdt: total, transactionId: entry.transaction.id };
    });

    if (result) {
      Audit.log('chain_deposit.credited', null, { userId, network, ...result });
      require('../Notifier').send(userId, 'deposit_chain', { amount: result.credit, usdt: result.usdt }, { button: 'wallet', path: '/wallet' }).catch(() => undefined);
    }
    return result;
  }
}

module.exports = new ChainDepositsService();
module.exports.NETWORKS = NETWORKS;
module.exports.REASON = REASON;
module.exports.referenceOf = referenceOf;
