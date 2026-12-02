const crypto = require("crypto");
const Storage = require("../../services/Storage");
const AppError = require("../../services/HttpError");
const Audit = require("../../services/Audit");

const DailyBox = Storage.db.dailyBox;
const User = Storage.db.user;
const sequelize = Storage.db.sequelize;

// The box of the day: once a day a player opens a box in the promo section
// and finds a prize - a reason to come back tomorrow, as the games around us
// give with their free daily case.
//
// What is in it. `weight` is the chance out of the sum of all weights
// (10 000: a weight of 30 is 0.3%).
//   money   - credited to the balance at once, to play with: it has to be
//             bet `wagerMultiplier` times before anything can be withdrawn
//             (users.wager_remaining, the same counter as the first deposit
//             bonus uses).
// Money only for now. A ticket of the weekly draw would cost nothing by
// itself, but the draw is held once there are enough tickets, each of them
// a friend who deposited: tickets from boxes would bring the prize out with
// no deposits behind it. That needs its own rule first.
//
// An average box costs about 0.12. To change the cost, change the weights
// here; the client shows the list as it is.
const PRIZES = [
  { type: 'money', value: 0.05, weight: 6300 },
  { type: 'money', value: 0.1, weight: 3000 },
  { type: 'money', value: 0.5, weight: 500 },
  { type: 'money', value: 1, weight: 170 },
  { type: 'money', value: 5, weight: 30 },
];

// The ledger reason of a money prize. Not "bonus": that one means the first
// deposit bonus was given (Transactions.hasFirstDepositBehind).
const REASON = 'daily_box';

function settings() {
  return require("../../services/Config").data.dailyBox;
}

function Transactions() {
  return require("../Transactions");
}

function boxError(factory, message, code) {
  return AppError[factory](message, [{ path: 'code', message: code }]);
}

const roundMoney = (value) => Math.round(Number(value) * 100) / 100;

class DailyBoxController {
  // The calendar day of `now` in the service's time zone, "2026-12-02".
  dayOf(now = new Date()) {
    return new Date(now.getTime() + this.offsetMs()).toISOString().slice(0, 10);
  }

  // When the next day begins there.
  nextDayAt(now = new Date()) {
    const local = new Date(now.getTime() + this.offsetMs());
    const nextMidnight = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate() + 1);
    return new Date(nextMidnight - this.offsetMs());
  }

  offsetMs() {
    return (Number(settings().utcOffsetHours) || 0) * 3600_000;
  }

  // One of `prizes` by weight. `random` (0 <= n < total) is for tests.
  pick(prizes, random = null) {
    const total = prizes.reduce((sum, prize) => sum + prize.weight, 0);
    let point = random === null ? crypto.randomInt(total) : random;
    for (const prize of prizes) {
      if (point < prize.weight) return prize;
      point -= prize.weight;
    }
    return prizes[prizes.length - 1];
  }

  // What the promo section shows: whether today's box is still closed, when
  // the next one comes, what the last one held, and what may be inside.
  async state(userId, now = new Date()) {
    const config = settings();
    const last = await DailyBox.findOne({ where: { user_id: userId }, order: [['day', 'DESC']] });
    const today = this.dayOf(now);
    const total = PRIZES.reduce((sum, prize) => sum + prize.weight, 0);

    return {
      enabled: Boolean(config.enabled),
      available: Boolean(config.enabled) && (!last || last.day !== today),
      next_at: this.nextDayAt(now).toISOString(),
      require_bot: Boolean(config.requireBotAccess),
      wager_multiplier: Number(config.wagerMultiplier) || 0,
      last: last ? { type: last.prize_type, value: Number(last.prize_value), day: last.day } : null,
      prizes: PRIZES.map((prize) => ({
        type: prize.type,
        value: prize.value,
        chance: Math.round((prize.weight / total) * 10000) / 100,
      })),
    };
  }

  // Opens today's box. `random` is for tests.
  async open(userId, { now = new Date(), random = null } = {}) {
    const config = settings();
    if (!config.enabled) {
      throw boxError('conflict', 'The box of the day is off', 'box_disabled');
    }

    const user = await User.findOne({ where: { id: userId } });
    if (!user) {
      throw AppError.notFound('User not found');
    }

    // Only for players the bot may write to: the box is also how the bot gets
    // to remind them of it. Asked of Telegram before any database lock.
    if (config.requireBotAccess) {
      await require("../Tasks").verifyBotMayWrite(user, { id: 0 });
    }

    const prize = this.pick(PRIZES, random);
    const day = this.dayOf(now);

    await sequelize.transaction(async (transaction) => {
      // One box a day, even for requests arriving together: the user row is
      // locked while today's box is looked for and recorded.
      await User.findOne({ where: { id: userId }, transaction, lock: transaction.LOCK.UPDATE });

      if (await DailyBox.findOne({ where: { user_id: userId, day }, transaction })) {
        throw boxError('conflict', 'The box of the day is already opened', 'already_opened');
      }

      const box = await DailyBox.create({
        user_id: userId, day, prize_type: prize.type, prize_value: prize.value, created_at: now,
      }, { transaction });

      if (prize.type === 'money') {
        const wager = roundMoney(prize.value * (Number(config.wagerMultiplier) || 0));
        await Transactions().increase(userId, prize.value, REASON, { box_id: box.id, wager }, true, transaction);
        await Transactions().changeWagerRemaining(userId, wager, transaction);
      }
    });

    Audit.log('daily_box.opened', null, { userId, day, type: prize.type, value: prize.value });

    return {
      prize: { type: prize.type, value: prize.value },
      ...(await this.state(userId, now)),
    };
  }
}

module.exports = new DailyBoxController();
module.exports.PRIZES = PRIZES;
module.exports.REASON = REASON;
