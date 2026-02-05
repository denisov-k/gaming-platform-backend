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
      balance: user.balance || 0,
      photo_url: user.photo_url || null,
      role: user.role_id
    }

    res.send(result);
  }

  async transaction(req, res) {
    console.log(req.body);

    const { token, type, value } = req.body;
    let result;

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

    if (type === 'purchase' && user.balance < value)
      return res.status(400).send({ message: 'Not enough funds' });

    if (['return', 'win'].includes(type))
      result = await Transactions.increase(user.id, value, type, {}, true);
    else if (['purchase'].includes(type))
      result = await Transactions.decrease(user.id, value, type, {}, true);
    else if (type === 'rake') {

      const referrer = await Storage.db.user.findOne({
        where: {
          id: user.referrer_id
        }
      }) || {};

      const rakebackPrc = referrer.rakeback || 0;
      let agencyPrc = 0;
      let agency = 0;

      if (referrer.referrer_id) {
        const agent = await Storage.db.user.findOne({
          where: {
            id: referrer.referrer_id
          },
          include: Storage.db.role
        });
        if (agent.role.name === 'superagent')
          agencyPrc = agent.agency;
      }

      let rakeback = value / 100 * rakebackPrc;
      const remainder = value - rakeback;
      if (agencyPrc) {
        agency = rakeback / 100 * agencyPrc;
        rakeback = rakeback - agency;
      }

      const rake = await Transactions.increase(
        1, remainder, 'rake', { source: user.id }, true);
      if (referrer.id) {
        await Transactions.increase(
          referrer.id, rakeback, 'rakeback', { source: user.id, rake_id: rake.id }, false);
        if (agencyPrc)
          await Transactions.increase(
            referrer.referrer_id, agency, 'agency', { source: user.id, rake_id: rake.id }, false);
      }
    }
    else
      return res.status(500).send({ message: 'Incorrect type' });

    res.send({ balance: result });
  }
}

let API = new APIController();

module.exports = API;
