const crypto = require('crypto');
const Storage = require('../Storage');
const Audit = require('../Audit');

const Raffle = Storage.db.raffle;
const User = Storage.db.user;
const MarketCollection = Storage.db.marketCollection;
const sequelize = Storage.db.sequelize;

// How often the server checks whether a draw is due.
const TICK_MS = 5 * 60_000;
// Staff roles never get tickets: players without an invite are assigned to
// user 1 (the admin), and staff accounts are not players.
const STAFF_ROLE_IDS = [2, 3];
// What counts as a deposit (controllers/Transactions).
const DEPOSIT_REASONS = ['deposit', 'deposit_wallet', 'deposit_cryptobot', 'deposit_gift', 'deposit_chain'];
const DRAW_LOCK_KEY = 'raffle-draw';

function settings() {
  return require('../Config').data.raffle;
}

function GiftMarket() {
  return require('../GiftMarket');
}

function Notifier() {
  return require('../Notifier');
}

// The reminder before a draw goes out this long before it.
const REMIND_BEFORE_MS = 2 * 3600_000;

function Transactions() {
  return require('../../controllers/Transactions');
}

// The next draw moment strictly after `after`: the configured weekday and
// hour, UTC.
function nextDrawAt(after, weekday, hourUtc) {
  const at = new Date(Date.UTC(after.getUTCFullYear(), after.getUTCMonth(), after.getUTCDate(), hourUtc));
  at.setUTCDate(at.getUTCDate() + ((weekday - at.getUTCDay() + 7) % 7));
  if (at <= after) at.setUTCDate(at.getUTCDate() + 7);
  return at;
}

// "Kirill" -> "Ki***": winners are shown to everybody.
function maskName(name) {
  const text = String(name || '').trim();
  if (!text) return '***';
  return `${Array.from(text).slice(0, 2).join('')}***`;
}

// Weekly prize draw for inviting friends.
//
// A ticket is an invited friend (users.referrer_id) who signed up after the
// previous draw, signed in through Telegram, made a deposit and has bet at
// least friend_min_wager in total (refunded bets do not count), all before
// the draw. Each ticket is one chance; the winner gets the prize as a gift
// withdrawal request that a moderator approves (and can reject if the
// tickets look fake). With fewer than min_tickets tickets there is no draw:
// the prize stays and the tickets count for the next week.
class RaffleService {
  constructor() {
    this.timer = null;
  }

  start() {
    if (!settings().enabled || this.timer) return false;
    const run = () => this.tick().catch((error) => {
      Audit.log('raffle.tick.failed', null, { error: error.message || String(error) });
    });
    this.timer = setInterval(run, TICK_MS);
    this.timer.unref?.();
    run();
    return true;
  }

  // The open draw, created when there is none.
  async current() {
    const open = await Raffle.findOne({ where: { status: 'open' }, order: [['draw_at', 'ASC']] });
    if (open) return open;

    const config = settings();
    const last = await Raffle.findOne({ order: [['draw_at', 'DESC']] });
    // After a draw, tickets start anew; after a roll-over they keep counting.
    const ticketsFrom = last ? (last.status === 'drawn' ? last.draw_at : last.tickets_from) : null;
    const drawAt = nextDrawAt(new Date(Math.max(Date.now(), last ? new Date(last.draw_at).getTime() : 0)),
      config.drawWeekday, config.drawHourUtc);

    const [raffle] = await Raffle.findOrCreate({
      where: { draw_at: drawAt },
      defaults: {
        draw_at: drawAt,
        tickets_from: ticketsFrom,
        status: 'open',
        prize_gift_id: config.prizeGiftId,
        min_tickets: config.minTickets,
        friend_min_wager: config.friendMinWager,
        // Tickets carried over were already announced.
        notified_tickets: last && last.status === 'rolled_over' ? (last.notified_tickets || {}) : {},
      },
    });

    return raffle;
  }

  // Tickets per inviter, counted up to `until`: [{ user_id, tickets }].
  async tickets(raffle, until, userId = null) {
    const [rows] = await sequelize.query(
      `SELECT u."referrer_id" AS "user_id", COUNT(*)::int AS "tickets"
         FROM "users" u
         JOIN "users" inviter ON inviter."id" = u."referrer_id"
        WHERE u."referrer_id" IS NOT NULL
          AND u."referrer_id" <> u."id"
          AND u."telegram_id" IS NOT NULL
          AND inviter."telegram_id" IS NOT NULL
          AND COALESCE(inviter."role_id", 1) NOT IN (:staff)
          AND (:from::timestamptz IS NULL OR u."createdAt" >= :from::timestamptz)
          AND u."createdAt" < :until
          ${userId ? 'AND u."referrer_id" = :userId' : ''}
          AND EXISTS (
            SELECT 1 FROM "transactions" d
             WHERE d."user_id" = u."id" AND d."reason" IN (:deposits)
               AND d."executed_at" IS NOT NULL AND d."executed_at" < :until
          )
          AND (
            SELECT COALESCE(SUM(CASE WHEN t."reason" = 'purchase' THEN t."amount" ELSE -t."amount" END), 0)
              FROM "transactions" t
             WHERE t."user_id" = u."id" AND t."reason" IN ('purchase', 'return')
               AND t."executed_at" IS NOT NULL AND t."executed_at" < :until
          ) >= :minWager
        GROUP BY u."referrer_id"
        ORDER BY u."referrer_id";`,
      {
        replacements: {
          staff: STAFF_ROLE_IDS,
          from: raffle.tickets_from || null,
          until,
          userId,
          deposits: DEPOSIT_REASONS,
          minWager: Number(raffle.friend_min_wager),
        },
      }
    );

    return rows.map((row) => ({ user_id: Number(row.user_id), tickets: Number(row.tickets) }));
  }

  // Friends invited in this round who do not bring a ticket yet.
  async pendingFriends(raffle, userId) {
    const [rows] = await sequelize.query(
      `SELECT COUNT(*)::int AS "count" FROM "users" u
        WHERE u."referrer_id" = :userId AND u."id" <> :userId
          AND (:from::timestamptz IS NULL OR u."createdAt" >= :from::timestamptz);`,
      { replacements: { userId, from: raffle.tickets_from || null } }
    );
    const invited = Number(rows[0]?.count || 0);
    const counted = (await this.tickets(raffle, new Date(), userId))[0]?.tickets || 0;
    return Math.max(invited - counted, 0);
  }

  // Runs due draws and tells players about tickets, the coming draw and its
  // results. Several servers may tick: one draws at a time.
  async tick(now = new Date()) {
    if (!settings().enabled) return;
    await this.sendPendingResults();

    const raffle = await this.current();

    if (new Date(raffle.draw_at) > now) {
      await this.notifyTickets(raffle, now);
      await this.remindBeforeDraw(raffle, now);
      return;
    }

    await this.draw(raffle.id);
    await this.sendPendingResults();
    await this.current();
  }

  // ---- bot messages (services/Notifier) ------------------------------------

  async prizeName(raffle) {
    return raffle.prize_name || (await this.prizeInfo(raffle.prize_gift_id).catch(() => null))?.name || 'Telegram gift';
  }

  // "+1 ticket" for every ticket a player has not been told about yet.
  async notifyTickets(raffle, now = new Date()) {
    const entries = await this.tickets(raffle, now);
    const told = { ...(raffle.notified_tickets || {}) };
    const fresh = entries.filter((entry) => entry.tickets > (Number(told[entry.user_id]) || 0));
    if (!fresh.length) return 0;

    const prize = await this.prizeName(raffle);
    for (const entry of fresh) {
      const added = entry.tickets - (Number(told[entry.user_id]) || 0);
      told[entry.user_id] = entry.tickets;
      await Notifier().send(entry.user_id, 'raffle_ticket', {
        added, tickets: entry.tickets, prize, drawAt: raffle.draw_at,
      }, { button: 'promo', path: '/promo?tab=raffle' });
    }
    await raffle.update({ notified_tickets: told });
    return fresh.length;
  }

  // Two hours before the draw, once, to everybody with tickets.
  async remindBeforeDraw(raffle, now = new Date()) {
    const left = new Date(raffle.draw_at).getTime() - now.getTime();
    if (raffle.reminded_at || left > REMIND_BEFORE_MS || left <= 0) return 0;

    await raffle.update({ reminded_at: now });
    const entries = await this.tickets(raffle, now);
    const prize = await this.prizeName(raffle);
    for (const entry of entries) {
      await Notifier().send(entry.user_id, 'raffle_reminder', { tickets: entry.tickets, prize }, { button: 'promo', path: '/promo?tab=raffle' });
    }
    return entries.length;
  }

  // Results of finished draws not announced yet: the winner, everybody else
  // with tickets, or the roll-over.
  async sendPendingResults() {
    const finished = await Raffle.findAll({
      where: { status: ['drawn', 'rolled_over'], results_sent_at: null },
      order: [['draw_at', 'ASC']],
    });

    for (const raffle of finished) {
      // Claimed first: a second server does not announce it again.
      const [claimed] = await Raffle.update(
        { results_sent_at: new Date() },
        { where: { id: raffle.id, results_sent_at: null } }
      );
      if (!claimed) continue;

      const entries = await this.tickets(raffle, raffle.draw_at);
      const prize = await this.prizeName(raffle);

      if (raffle.status === 'rolled_over') {
        for (const entry of entries) {
          await Notifier().send(entry.user_id, 'raffle_rolled_over', { tickets: entry.tickets, prize }, { button: 'promo', path: '/promo?tab=raffle' });
        }
        continue;
      }

      const winner = raffle.winner_user_id ? await User.findByPk(raffle.winner_user_id) : null;
      for (const entry of entries) {
        if (entry.user_id === raffle.winner_user_id) {
          await Notifier().send(entry.user_id, 'raffle_won', {
            tickets: entry.tickets, total: raffle.total_tickets, prize,
          }, { button: 'open', path: '/promo?tab=raffle' });
        } else {
          await Notifier().send(entry.user_id, 'raffle_lost', {
            prize, winner: maskName(winner?.name),
          }, { button: 'promo', path: '/promo?tab=raffle' });
        }
      }
    }
  }

  async draw(raffleId) {
    const pending = await Raffle.findByPk(raffleId);
    if (!pending || pending.status !== 'open') return pending;
    let quote = null;

    // The prize is priced before the transaction (it asks the market), and
    // only if there will be a draw. Tickets are fixed by draw_at, so the
    // count does not change in between.
    const expected = (await this.tickets(pending, pending.draw_at)).reduce((sum, entry) => sum + entry.tickets, 0);

    if (expected >= pending.min_tickets) {
      try {
        quote = await GiftMarket().quoteWithdrawal(pending.prize_gift_id);
      } catch (error) {
        // Priced again at the next tick.
        Audit.log('raffle.prize_quote_failed', null, { raffleId, error: error.message || String(error) });
      }
    }

    return sequelize.transaction(async (transaction) => {
      await sequelize.query('SELECT pg_advisory_xact_lock(hashtext(:key));', {
        replacements: { key: DRAW_LOCK_KEY },
        transaction,
      });
      const raffle = await Raffle.findByPk(raffleId, { transaction, lock: transaction.LOCK.UPDATE });
      if (!raffle || raffle.status !== 'open') return raffle;

      const entries = await this.tickets(raffle, raffle.draw_at);
      const total = entries.reduce((sum, entry) => sum + entry.tickets, 0);

      if (total < raffle.min_tickets) {
        await raffle.update({ status: 'rolled_over', total_tickets: total, drawn_at: new Date() }, { transaction });
        Audit.log('raffle.rolled_over', null, { raffleId, tickets: total, minTickets: raffle.min_tickets });
        return raffle;
      }

      if (!quote) return raffle;

      // A fair pick: every ticket has the same chance.
      let pick = crypto.randomInt(total);
      const winner = entries.find((entry) => {
        if (pick < entry.tickets) return true;
        pick -= entry.tickets;
        return false;
      });

      const request = await Transactions().createPrizeRequest(winner.user_id, quote, {
        raffle_id: raffle.id,
        raffle_tickets: winner.tickets,
        raffle_total_tickets: total,
      }, transaction);

      await raffle.update({
        status: 'drawn',
        total_tickets: total,
        winner_user_id: winner.user_id,
        winner_tickets: winner.tickets,
        prize_name: quote.title,
        prize_request_id: request.id,
        drawn_at: new Date(),
      }, { transaction });

      Audit.log('raffle.drawn', null, {
        raffleId, winnerId: winner.user_id, tickets: winner.tickets, total, requestId: request.id, price: quote.price,
      });
      return raffle;
    });
  }

  // The prize as players see it: name, picture, rough value in dollars.
  async prizeInfo(prizeGiftId) {
    const parsed = GiftMarket().parseMarketGiftId(prizeGiftId);
    const collection = parsed ? await MarketCollection.findOne({ where: { gift_id: parsed.giftId } }) : null;

    if (!collection) return null;

    const starsUsd = require('../Config').data.giftMarket.starsBuyUsd;
    return {
      name: collection.title,
      image: `media/gifts/collection-${collection.gift_id}`,
      value_usd: collection.buy_stars > 0 ? Math.round(collection.buy_stars * starsUsd) : null,
    };
  }

  // GET /promo/raffle
  async overview(userId) {
    if (!settings().enabled) return { enabled: false };
    userId = Number(userId);

    const raffle = await this.current();
    const now = new Date();
    const entries = await this.tickets(raffle, now);
    const total = entries.reduce((sum, entry) => sum + entry.tickets, 0);
    const mine = entries.find((entry) => entry.user_id === userId)?.tickets || 0;
    const last = await Raffle.findOne({
      where: { status: ['drawn', 'rolled_over'] },
      order: [['draw_at', 'DESC']],
    });
    const lastWinner = last?.winner_user_id ? await User.findByPk(last.winner_user_id) : null;
    const wins = await Raffle.count({ where: { winner_user_id: userId } });

    return {
      enabled: true,
      draw_at: raffle.draw_at,
      prize: await this.prizeInfo(raffle.prize_gift_id),
      min_tickets: raffle.min_tickets,
      friend_min_wager: Number(raffle.friend_min_wager),
      total_tickets: total,
      my_tickets: mine,
      my_pending_friends: await this.pendingFriends(raffle, userId),
      // This round carries tickets of earlier weeks without a draw.
      rolled_over: Boolean(last && last.status === 'rolled_over' && raffle.tickets_from && last.tickets_from
        && new Date(raffle.tickets_from).getTime() === new Date(last.tickets_from).getTime()),
      last: last
        ? {
          draw_at: last.draw_at,
          status: last.status,
          total_tickets: last.total_tickets,
          prize_name: last.prize_name,
          winner_name: lastWinner ? maskName(lastWinner.name) : null,
          you_won: last.winner_user_id === userId,
        }
        : null,
      my_wins: wins,
    };
  }
}

module.exports = new RaffleService();
module.exports.nextDrawAt = nextDrawAt;
module.exports.maskName = maskName;
