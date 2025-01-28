const Storage = require("../Storage");
const Transaction = Storage.db.transaction;
const User = Storage.db.user;

class TransactionsController {

  async increase(boc, amount, address) {
    /*const cell = TonWeb.boc.Cell.fromBoc(base64ToUint8Array(boc));
    console.log(cell);

    return cell;*/

    let user = await User.findOne({
      where: {
        address: address,
      },
    });

    if (!user)
      throw new Error('No user with specified address');

    return Transaction.create({
      user_id: user.id,
      amount,
      type: 'increase'
    });
  }

  async decrease(amount, id) {
    /*const cell = TonWeb.boc.Cell.fromBoc(base64ToUint8Array(boc));
    console.log(cell);

    return cell;*/

    let user = await User.findOne({
      where: {
        id: id,
      },
    });

    if (!user)
      throw new Error('No user with specified address');

    return Transaction.create({
      user_id: user.id,
      amount,
      type: 'decrease'
    });
  }
}

let Transactions = new TransactionsController();

module.exports = Transactions;