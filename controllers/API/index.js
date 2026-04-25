const Storage = require("../../services/Storage");
const Transactions = require("../Transactions");
const GameAuth = require("../../services/GameAuth");
const Audit = require("../../services/Audit");

class APIController {

  async identify(req, res) {
    if (!req.query.token)
      return res.status(400).send({ message: 'Missing token value' });

    let user;

    try {
      ({ user } = await GameAuth.resolveToken(req.query.token));
    } catch (error) {
      Audit.log('api.identify.denied', req, { error: error.message });
      return res.status(401).send({ message: 'Invalid token' });
    }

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
    const { token, type, value } = req.body;
    let result;
    const normalizedValue = Number(value);

    if (!token)
      return res.status(400).send({ message: 'Missing token value' });
    if (!type)
      return res.status(400).send({ message: 'Missing type value' });
    if (!Number.isFinite(normalizedValue) || normalizedValue <= 0)
      return res.status(400).send({ message: 'Missing value' });

    let user;

    try {
      ({ user } = await GameAuth.resolveToken(token));
    } catch (error) {
      Audit.log('api.transaction.denied', req, { error: error.message, type });
      return res.status(401).send({ message: 'Invalid token' });
    }

    if (type === 'purchase' && user.balance < normalizedValue)
      return res.status(400).send({ message: 'Not enough funds' });

    if (['return', 'win'].includes(type))
      result = await Transactions.increase(user.id, normalizedValue, type, {}, true);
    else if (['purchase'].includes(type))
      result = await Transactions.decrease(user.id, normalizedValue, type, {}, true);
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

      let rakeback = normalizedValue / 100 * rakebackPrc;
      const remainder = normalizedValue - rakeback;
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
      return res.status(400).send({ message: 'Incorrect type' });

    Audit.log('api.transaction.accepted', req, { userId: user.id, type, value: normalizedValue });
    res.send(result);
  }
}

let API = new APIController();

module.exports = API;
