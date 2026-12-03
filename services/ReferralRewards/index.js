// What a player earns from the friends they invited: a share of every real
// bet the friends place, for as long as they play (Config.referral).
//
// The share is of the bet, not of the friend's loss: the game keeps 3% of
// what is bet on average, and this gives the inviter `turnoverPercent` of it
// (1% of every bet: a third of what the game keeps). A friend's luck does not
// change it, and a player who invites themselves from a second account gets
// back less than the game keeps - there is nothing to farm.
//
// Nothing in the betting code calls this. A timer adds up each friend's
// bets (less the ones returned) and credits the inviter what is owed and not
// credited yet, rounded down to the cent: the rest is credited once it has
// grown to a cent. Credits go where the old referral earnings went - the
// inviter's rewards to collect in the Friends section (reason "rakeback",
// not executed until collected; see Transactions.collect).
const Storage = require('../Storage');
const Audit = require('../Audit');

const sequelize = Storage.db.sequelize;

const TICK_MS = 10 * 60_000;
const LOCK_KEY = 'referral-rewards';
// Staff are not inviters: a player without an invite belongs to user 1.
const STAFF_ROLE_IDS = [2, 3];
const REASON = 'rakeback';
const KIND = 'referral_bets';

function settings() {
  return require('../Config').data.referral || {};
}

function Transactions() {
  return require('../../controllers/Transactions');
}

class ReferralRewardsService {
  constructor() {
    this.timer = null;
  }

  start() {
    if (!settings().enabled || this.timer) return false;
    const run = () => this.accrue().catch((error) => {
      Audit.log('referral_rewards.failed', null, { error: error.message || String(error) });
    });
    this.timer = setInterval(run, TICK_MS);
    this.timer.unref?.();
    setTimeout(run, 30_000).unref?.();
    return true;
  }

  rate() {
    return Math.max(Number(settings().turnoverPercent) || 0, 0) / 100;
  }

  // Each inviter and friend: what the friend has bet (less returns), and
  // what the inviter has been credited for them so far.
  async balances(inviterId = null) {
    const [rows] = await sequelize.query(
      `SELECT u."referrer_id" AS "inviter", u."id" AS "friend",
              COALESCE(SUM(CASE WHEN t."reason" = 'purchase' THEN t."amount" ELSE -t."amount" END), 0) AS "bets",
              COALESCE((
                SELECT SUM(r."amount") FROM "transactions" r
                 WHERE r."user_id" = u."referrer_id" AND r."reason" = :reason
                   AND r."reason_data"->>'kind' = :kind
                   AND r."reason_data"->>'source' = u."id"::text
              ), 0) AS "credited"
         FROM "users" u
         JOIN "users" inviter ON inviter."id" = u."referrer_id"
         JOIN "transactions" t ON t."user_id" = u."id"
          AND t."reason" IN ('purchase', 'return') AND t."executed_at" IS NOT NULL
        WHERE u."referrer_id" IS NOT NULL
          AND u."referrer_id" <> 1
          AND u."referrer_id" <> u."id"
          AND COALESCE(inviter."role_id", 1) NOT IN (:staff)
          ${inviterId ? 'AND u."referrer_id" = :inviterId' : ''}
        GROUP BY u."referrer_id", u."id";`,
      { replacements: { reason: REASON, kind: KIND, staff: STAFF_ROLE_IDS, inviterId } }
    );
    return rows.map((row) => ({
      inviter: Number(row.inviter),
      friend: Number(row.friend),
      bets: Number(row.bets),
      credited: Number(row.credited),
    }));
  }

  // Credits what is owed. One server at a time: the others wait for the lock
  // and then find nothing left to credit.
  async accrue() {
    const rate = this.rate();
    if (!(rate > 0)) return 0;

    return sequelize.transaction(async (transaction) => {
      await sequelize.query('SELECT pg_advisory_xact_lock(hashtext(:key));', {
        replacements: { key: LOCK_KEY },
        transaction,
      });

      const rows = await this.balances();
      let credited = 0;
      for (const row of rows) {
        const owed = Math.floor(Math.max(row.bets, 0) * rate * 100 + 1e-9) / 100;
        const due = Math.round((owed - row.credited) * 100) / 100;
        if (!(due >= 0.01)) continue;
        await Transactions().increase(row.inviter, due, REASON, {
          kind: KIND,
          source: row.friend,
          bets: Math.round(row.bets * 100) / 100,
          percent: Number(settings().turnoverPercent),
        }, false, transaction);
        credited += 1;
      }
      if (credited) Audit.log('referral_rewards.credited', null, { entries: credited });
      return credited;
    });
  }
}

module.exports = new ReferralRewardsService();
module.exports.REASON = REASON;
module.exports.KIND = KIND;
