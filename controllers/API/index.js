const Storage = require("../../services/Storage");
const Transactions = require("../Transactions");
const GameAuth = require("../../services/GameAuth");
const Audit = require("../../services/Audit");
const Money = require("../../services/Money");
const AppError = require("../../services/HttpError");

class APIController {

  async identify(req, res) {
    if (!req.query.token) {
      throw AppError.badRequest('Missing token value');
    }

    let user;

    try {
      ({ user } = await GameAuth.resolveToken(req.query.token));
    } catch (error) {
      Audit.log('api.identify.denied', req, { error: error.message });
      throw AppError.unauthorized('Invalid token');
    }

    const result = {
      id: user.id,
      name: user.name || "",
      email: user.email || "",
      balance: user.balance || 0,
      photo_url: user.photo_url || null,
      role: user.role_id
    }

    return res.send(result);
  }

  async transaction(req, res) {
    const { token, type, value } = req.body;
    let result;
    let normalizedValue;

    if (!token) {
      throw AppError.badRequest('Missing token value');
    }
    if (!type) {
      throw AppError.badRequest('Missing type value');
    }
    try {
      normalizedValue = Money.normalizeAmount(value);
    } catch (_error) {
      throw AppError.badRequest('Missing value');
    }

    let user;

    try {
      ({ user } = await GameAuth.resolveToken(token));
    } catch (error) {
      Audit.log('api.transaction.denied', req, { error: error.message, type });
      throw AppError.unauthorized('Invalid token');
    }

    if (type === 'purchase' && user.balance < normalizedValue) {
      throw AppError.conflict('Not enough funds');
    }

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
        if (agent?.role?.name === 'superagent')
          agencyPrc = agent.agency;
      }

      let rakeback = Money.roundAmount(normalizedValue / 100 * rakebackPrc);
      const remainder = Money.roundAmount(normalizedValue - rakeback);
      if (agencyPrc) {
        agency = Money.roundAmount(rakeback / 100 * agencyPrc);
        rakeback = Money.roundAmount(rakeback - agency);
      }

      const rake = await Transactions.increase(
        1, remainder, 'rake', { source: user.id }, true);
      if (referrer.id) {
        await Transactions.increase(
          referrer.id, rakeback, 'rakeback', { source: user.id, rake_id: rake.transaction.id }, false);
        if (agencyPrc)
          await Transactions.increase(
            referrer.referrer_id, agency, 'agency', { source: user.id, rake_id: rake.transaction.id }, false);
      }
      result = await Transactions.updateUserBalance(user.id);
    }
    else {
      throw AppError.badRequest('Incorrect type');
    }

    Audit.log('api.transaction.accepted', req, { userId: user.id, type, value: normalizedValue });
    return res.send(result);
  }
}

let API = new APIController();

module.exports = API;
