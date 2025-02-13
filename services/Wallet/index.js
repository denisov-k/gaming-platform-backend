const Transactions = require('../../controllers/Transactions');
const axios = require('axios');
const {mnemonicToWalletKey} = require("@ton/crypto");
const { WalletContractV4 } = require("@ton/ton");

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
      console.log(e);
    }

    history.pop();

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

      if (value > 0)
        await Transactions.deposit(address, value, reason);
    }

    setTimeout(checkTransactions, 5000);
  }

  return checkTransactions();
}