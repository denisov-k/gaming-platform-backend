const Transactions = require('../../controllers/Transactions');
const axios = require('axios');
const Audit = require('../../services/Audit');

const POLL_INTERVAL_MS = 5000;

module.exports = async function () {

  async function getTransactions(account, limit, lt) {
    const transport = axios.create();

    return transport.get('https://testnet.toncenter.com/api/v3/transactions', {
      params:
        {
          account,
          limit,
          offset: 0,
          start_lt: lt,
          sort: "desc"
        }
    }).then(res => res.data.transactions);
  }

  const address = await Transactions.getWalletForDeposit();
  Audit.log('wallet.listener.started', null, { address });

  async function checkTransactions() {
    let history = [];
    const lastDeposit = await Transactions.getLastDeposit();

    try {
      if (lastDeposit)
        history = await getTransactions(address, 100, lastDeposit.reason_data.lt);
      else
        //history = await tonweb.getTransactions(address, 100);
        history = await getTransactions(address, 100);
    } catch (e) {
      Audit.log('wallet.listener.fetch_failed', null, { error: e.message || String(e) });
      setTimeout(checkTransactions, POLL_INTERVAL_MS);
      return;
    }

    history.pop();

    try {
      for (const transaction of history.reverse()) {
        if (!transaction.in_msg.source)
          continue;

        const value = Number(transaction.in_msg.value) / 1000000000;
        const address = transaction.in_msg.source.toLowerCase();
        const reason = {
          lt: transaction.lt,
          hash: transaction.hash,
          source: address
        };

        if (value <= 0)
          continue;

        try {
          await Transactions.deposit(address, value, reason);
        } catch (error) {
          Audit.log('wallet.listener.deposit_failed', null, {
            error: error.message || String(error),
            hash: transaction.hash,
            source: address
          });
        }
      }
    } finally {
      setTimeout(checkTransactions, POLL_INTERVAL_MS);
    }
  }

  return checkTransactions();
}
