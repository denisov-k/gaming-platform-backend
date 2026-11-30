// Report on traffic sources: for the accounts created in a period, grouped by
// the source tag of the link they came from (users.source, see
// parseStartParam in controllers/Auth), how many signed up, played, deposited,
// and how much money they brought in and took out.
//
// Accounts without a tag are grouped as "(referral)" when another player
// invited them and "(none)" otherwise.
const Storage = require('../Storage');

// Every way money comes in: Stars, TON wallet, Crypto Bot.
const DEPOSIT_REASONS = ['deposit', 'deposit_wallet', 'deposit_cryptobot', 'deposit_gift', 'deposit_chain'];
const DAY_MS = 24 * 3600e3;
// Accounts without an invite belong to user 1 (see resolveReferral).
const ROOT_USER_ID = 1;

const money = (value) => Math.round(Number(value || 0) * 100) / 100;
const share = (part, total) => (total ? Math.round((part / total) * 1000) / 10 : 0);

function toRow(row) {
  const signups = Number(row.signups);
  const depositors = Number(row.depositors);
  const deposited = money(row.deposited);
  const withdrawn = money(row.withdrawn);
  const wagered = money(row.wagered);
  const returned = money(row.returned);

  return {
    source: row.source,
    signups,
    // Made at least one real bet in a game.
    players: Number(row.players),
    depositors,
    deposit_percent: share(depositors, signups),
    deposits: Number(row.deposits),
    deposited,
    average_deposit_per_depositor: depositors ? money(deposited / depositors) : 0,
    deposited_per_signup: signups ? money(deposited / signups) : 0,
    // Paid out (completed withdrawals only).
    withdrawn,
    net_deposits: money(deposited - withdrawn),
    wagered,
    // Bets minus wins and refunds: what the games kept.
    game_revenue: money(wagered - returned),
  };
}

module.exports = {
  // days: accounts created within the last `days` days.
  async getReport({ days = 30 } = {}) {
    const since = new Date(Date.now() - days * DAY_MS);

    const [rows] = await Storage.db.sequelize.query(
      `WITH cohort AS (
         SELECT u."id",
                COALESCE(u."source",
                         CASE WHEN u."referrer_id" IS NOT NULL AND u."referrer_id" <> :rootUserId
                              THEN '(referral)' ELSE '(none)' END) AS "source"
           FROM "users" u
          WHERE u."createdAt" >= :since
       ),
       totals AS (
         SELECT t."user_id",
                COUNT(*) FILTER (WHERE t."type" = 'increase' AND t."reason" IN (:depositReasons)) AS "deposits",
                COALESCE(SUM(t."amount") FILTER (WHERE t."type" = 'increase' AND t."reason" IN (:depositReasons)), 0) AS "deposited",
                COALESCE(SUM(t."amount") FILTER (WHERE t."type" = 'decrease' AND t."reason" = 'withdraw'
                                                   AND t."reason_data"->>'status' = 'completed'), 0) AS "withdrawn",
                COALESCE(SUM(t."amount") FILTER (WHERE t."type" = 'decrease' AND t."reason" = 'purchase'), 0) AS "wagered",
                COALESCE(SUM(t."amount") FILTER (WHERE t."type" = 'increase' AND t."reason" IN ('win', 'return')), 0) AS "returned"
           FROM "transactions" t
           JOIN cohort c ON c."id" = t."user_id"
          WHERE t."executed_at" IS NOT NULL
          GROUP BY t."user_id"
       )
       SELECT c."source",
              COUNT(*)::int AS "signups",
              COUNT(*) FILTER (WHERE m."wagered" > 0)::int AS "players",
              COUNT(*) FILTER (WHERE m."deposits" > 0)::int AS "depositors",
              COALESCE(SUM(m."deposits"), 0)::int AS "deposits",
              COALESCE(SUM(m."deposited"), 0) AS "deposited",
              COALESCE(SUM(m."withdrawn"), 0) AS "withdrawn",
              COALESCE(SUM(m."wagered"), 0) AS "wagered",
              COALESCE(SUM(m."returned"), 0) AS "returned"
         FROM cohort c
         LEFT JOIN totals m ON m."user_id" = c."id"
        GROUP BY c."source"
        ORDER BY COALESCE(SUM(m."deposited"), 0) DESC, COUNT(*) DESC, c."source";`,
      { replacements: { since, rootUserId: ROOT_USER_ID, depositReasons: DEPOSIT_REASONS } }
    );

    const sources = rows.map(toRow);
    const sum = (field) => sources.reduce((total, row) => total + row[field], 0);
    const signups = sum('signups');
    const depositors = sum('depositors');
    const deposited = money(sum('deposited'));
    const withdrawn = money(sum('withdrawn'));

    return {
      since: since.toISOString(),
      days,
      total: {
        signups,
        players: sum('players'),
        depositors,
        deposit_percent: share(depositors, signups),
        deposits: sum('deposits'),
        deposited,
        withdrawn,
        net_deposits: money(deposited - withdrawn),
        wagered: money(sum('wagered')),
        game_revenue: money(sum('game_revenue')),
      },
      sources,
    };
  },
};
