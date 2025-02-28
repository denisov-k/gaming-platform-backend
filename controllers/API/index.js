const Storage = require("../../services/Storage");
const Transactions = require("../Transactions");

class APIController {

  async identify(req, res) {
    if (!req.query.token)
      return res.status(500).send({ message: 'Missing token value' });

    const session = await Storage.db.session.findOne({
      where: {
        token: req.query.token
      }
    })

    if (!session)
      return res.status(500).send({ message: 'Session not found' });

    const user = await Storage.db.user.findOne({
      where: {
        id: session.user_id
      }
    })

    if (!user)
      return res.status(500).send({ message: 'User not found' });

    const result = {
      id: user.id,
      name: user.name || "",
      email: user.email || "",
      balance: user.balance || 0
    }

    res.send(result);
  }

  async transaction(req, res) {
    console.log(req.body);

    const { token, type, value } = req.body;

    if (!token)
      return res.status(500).send({ message: 'Missing token value' });
    if (!type)
      return res.status(500).send({ message: 'Missing type value' });
    if (!value)
      return res.status(500).send({ message: 'Missing value' });

    const session = await Storage.db.session.findOne({
      where: {
        token: token
      }
    })

    if (!session)
      return res.status(500).send({ message: 'Session not found' });

    const user = await Storage.db.user.findOne({
      where: {
        id: session.user_id
      }
    })

    if (!user)
      return res.status(500).send({ message: 'User not found' });

    let result;

    if (['return', 'win'].includes(type))
      result = await Transactions.increase(user.id, value, type, {}, true);
    else if (['purchase'].includes(type))
      result = await Transactions.decrease(user.id, value, type, {}, true);
    else
      return res.status(500).send({ message: 'Incorrect type' });

    res.send({ balance: result });
  }
}

let API = new APIController();

module.exports = API;