const Storage = require("../../services/Storage");
const Transactions = require("../Transactions");
const GameAuth = require("../../services/GameAuth");
const Audit = require("../../services/Audit");
const Money = require("../../services/Money");
const AppError = require("../../services/HttpError");

// The player a game server names: by game token, or by platform user id.
// Both come only from a game server (the routes require the shared game
// key). The id is what keeps a long game session working after the
// 15-minute token has expired.
async function resolvePlayer(req, { token, user_id: userId }, auditEvent, auditData = {}) {
  if (userId) {
    const user = await Storage.db.user.findOne({ where: { id: Number(userId) } });

    if (!user) {
      Audit.log(auditEvent, req, { ...auditData, error: 'User not found', userId: Number(userId) });
      throw AppError.notFound('User not found');
    }

    return user;
  }

  if (!token) {
    throw AppError.badRequest('Missing token value');
  }

  try {
    const { user } = await GameAuth.resolveToken(token);
    return user;
  } catch (error) {
    Audit.log(auditEvent, req, { ...auditData, error: error.message });
    throw AppError.unauthorized('Invalid token');
  }
}

class APIController {

  async identify(req, res) {
    const user = await resolvePlayer(req, req.query, 'api.identify.denied');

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
    const { type, value, reference, reverses } = req.body;
    let result;
    let normalizedValue;

    if (!type) {
      throw AppError.badRequest('Missing type value');
    }
    try {
      normalizedValue = Money.normalizeAmount(value);
    } catch (_error) {
      throw AppError.badRequest('Missing value');
    }

    const user = await resolvePlayer(req, req.body, 'api.transaction.denied', { type });

    if (reverses && type !== 'return') {
      throw AppError.badRequest('Only a return can reverse a bet');
    }

    // Referenced bets, wins and refunds: applied once per reference.
    if (reference && ['purchase', 'win', 'return'].includes(type)) {
      let amount = normalizedValue;

      if (reverses) {
        // Refund exactly what the bet took - and only if it was taken.
        const original = await Transactions.findByReference(reverses);

        if (!original || original.user_id !== user.id || original.type !== 'decrease') {
          Audit.log('api.transaction.reverse_skipped', req, { userId: user.id, reference, reverses });
          return res.send({ ...(await Transactions.getBalanceState(user.id)), skipped: true });
        }

        amount = original.amount;
      }

      result = await Transactions.applyReferencedEntry({
        userId: user.id,
        amount,
        type: type === 'purchase' ? 'decrease' : 'increase',
        reason: type,
        reference,
        reverses: reverses || null,
        requireFunds: type === 'purchase',
      });

      Audit.log('api.transaction.accepted', req, {
        userId: user.id, type, value: amount, reference, replayed: Boolean(result.replayed)
      });
      return res.send(result);
    }

    if (type === 'purchase' && user.balance < normalizedValue) {
      throw AppError.conflict('Not enough funds');
    }

    if (['return', 'win'].includes(type))
      result = await Transactions.increase(user.id, normalizedValue, type, {}, true);
    else if (['purchase'].includes(type))
      result = await Transactions.decrease(user.id, normalizedValue, type, {}, true, undefined, { requireFunds: true });
    else if (type === 'rake') {

      const referrer = await Storage.db.user.findOne({
        where: {
          id: user.referrer_id
        }
      }) || {};

      // Percentages from the database are clamped: whatever is stored, a
      // referrer never gets more than the rake itself.
      const clampPercent = (value) => Math.min(Math.max(Number(value) || 0, 0), 100);
      const rakebackPrc = clampPercent(referrer.rakeback);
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
          agencyPrc = clampPercent(agent.agency);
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
        if (rakeback > 0)
          await Transactions.increase(
            referrer.id, rakeback, 'rakeback', { source: user.id, rake_id: rake.transaction.id }, false);
        if (agencyPrc && agency > 0)
          await Transactions.increase(
            referrer.referrer_id, agency, 'agency', { source: user.id, rake_id: rake.transaction.id }, false);
      }
      result = await Transactions.getBalanceState(user.id);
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
