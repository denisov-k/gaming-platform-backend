const Transactions = require('../../controllers/Transactions');
const TonWeb = require('tonweb');

module.exports = function () {

  const tonProvider = new TonWeb.HttpProvider('https://testnet.toncenter.com/api/v2/jsonRPC',
    /*{apiKey: 'YOUR_TESTNET_TONCENTER_API_KEY'}*/);
  const tonweb = new TonWeb(tonProvider);
  const address = require('../../services/Config').data['ton']['publicKey'];
  const Address = TonWeb.utils.Address;


  async function checkTransactions() {
    let history = [];
    const lastDeposit = await Transactions.getLastDeposit();

    try {
      history = await tonweb.getTransactions(address, 100, null, lastDeposit?.reason_data.hash, lastDeposit?.reason_data.lt);
    } catch (e) {
      console.log(e);
    }

    for (const transaction of history.reverse()) {
      if (!transaction.in_msg.source)
        continue;

      const value = Number(transaction.in_msg.value) / 1000000000;
      const address = new Address(transaction.in_msg.source);
      const walletId = address.toString(true, true, false, true);
      const { lt, hash } = transaction.transaction_id;

      if (value > 0)
        await Transactions.deposit(walletId, value, { lt, hash });
    }

    setTimeout(checkTransactions, 5000);
  }

  return checkTransactions();
}