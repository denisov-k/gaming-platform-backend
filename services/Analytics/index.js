// Product analytics: events from the apps and the server, and the report
// for the admin page (activity, returns, the way to the first deposit,
// money by day, the bot's messages, event counts).
//
// Events are kept here, in our database: nothing about the players goes to
// outside services. Money is never stored as an event; the report reads it
// from transactions.
const Storage = require('../Storage');
const Audit = require('../Audit');

const AnalyticsEvent = Storage.db.analyticsEvent;
const sequelize = Storage.db.sequelize;

// What the apps may send. Anything else is dropped, so a typo or a forged
// request does not fill the table.
const CLIENT_EVENTS = new Set([
  // platform
  'app_open', 'tab_view', 'deposit_open', 'deposit_method', 'deposit_submit',
  'deposit_chain_copy', 'withdraw_open', 'raffle_view', 'raffle_invite', 'raffle_copy', 'raffle_how',
  'task_start', 'language_change', 'write_access', 'deposit_error', 'invite',
  // the crash game (forwarded by the platform)
  'onboarding_finish', 'demo_round', 'mode_switch', 'demo_hint_click', 'write_access_hint',
  'game_loaded', 'onboarding_step', 'first_visit', 'bonus_offer', 'scene_frame', 'scene_parts',
  // the box of the day (promo section)
  'daily_box',
]);
const SOURCES = new Set(['platform', 'crash']);
// game_loaded carries the stages of the start and the device, scene_parts
// the parts of the first frame: over a dozen.
const MAX_PROPS = 16;
const DEPOSIT_REASONS = ['deposit', 'deposit_wallet', 'deposit_cryptobot', 'deposit_gift', 'deposit_chain'];
const DAY_MS = 86_400_000;

// Up to MAX_PROPS short scalar values; nothing nested, nothing long.
function cleanProps(props) {
  if (!props || typeof props !== 'object' || Array.isArray(props)) return {};
  const clean = {};
  for (const [key, value] of Object.entries(props).slice(0, MAX_PROPS)) {
    if (!/^[a-z_][a-z0-9_]{0,31}$/i.test(key)) continue;
    if (typeof value === 'string') clean[key] = value.slice(0, 64);
    else if (typeof value === 'number' && Number.isFinite(value)) clean[key] = value;
    else if (typeof value === 'boolean') clean[key] = value;
  }
  return clean;
}

const round = (value) => Math.round(Number(value || 0) * 100) / 100;
const percent = (part, total) => (total ? Math.round((part / total) * 1000) / 10 : 0);

class AnalyticsService {
  // Events from an app: [{ name, props, source }]. Unknown ones are skipped.
  async trackClient(userId, events) {
    const rows = (Array.isArray(events) ? events : [])
      .filter((event) => CLIENT_EVENTS.has(event?.name))
      .slice(0, 20)
      .map((event) => ({
        user_id: userId || null,
        name: event.name,
        source: SOURCES.has(event.source) ? event.source : 'platform',
        props: cleanProps(event.props),
      }));
    if (rows.length) await AnalyticsEvent.bulkCreate(rows);
    return rows.length;
  }

  // An event of the server itself (e.g. the bot's messages). Never fails the
  // caller.
  track(userId, name, props = {}, source = 'server') {
    return AnalyticsEvent.create({ user_id: userId || null, name, source, props: cleanProps(props) })
      .catch((error) => Audit.log('analytics.track_failed', null, { name, error: error.message || String(error) }));
  }

  async report({ days = 30 } = {}) {
    const now = new Date();
    const since = new Date(now.getTime() - days * DAY_MS);

    const [activity, retention, funnel, money, bot, events] = await Promise.all([
      this.activity(since, now),
      this.retention(now),
      this.funnel(since),
      this.money(since),
      this.bot(since),
      this.eventCounts(since),
    ]);

    return { days, generated_at: now.toISOString(), activity, retention, funnel, money, bot, events };
  }

  // A player is active on a day if they opened the app or placed a real bet.
  activeSql() {
    return `
      SELECT "user_id", "created_at" AS "at" FROM "analytics_events"
       WHERE "name" = 'app_open' AND "user_id" IS NOT NULL AND "created_at" >= :activeSince
      UNION ALL
      SELECT "user_id", "createdAt" AS "at" FROM "transactions"
       WHERE "reason" = 'purchase' AND "createdAt" >= :activeSince`;
  }

  // Active players by day, and over the last 1, 7 and 30 days.
  async activity(since, now) {
    const activeSince = new Date(Math.min(since.getTime(), now.getTime() - 30 * DAY_MS));
    const [daily] = await sequelize.query(
      `WITH active AS (${this.activeSql()})
       SELECT to_char(d, 'YYYY-MM-DD') AS "day",
              (SELECT COUNT(DISTINCT a."user_id") FROM active a
                WHERE a."at" >= d AND a."at" < d + INTERVAL '1 day')::int AS "dau",
              (SELECT COUNT(*) FROM "users" u
                WHERE u."createdAt" >= d AND u."createdAt" < d + INTERVAL '1 day')::int AS "signups"
         FROM generate_series(date_trunc('day', :since::timestamptz), date_trunc('day', :now::timestamptz), INTERVAL '1 day') d
        ORDER BY d;`,
      { replacements: { activeSince, since, now } }
    );
    const [[totals]] = await sequelize.query(
      `WITH active AS (${this.activeSql()})
       SELECT COUNT(DISTINCT "user_id") FILTER (WHERE "at" >= :day)::int AS "dau",
              COUNT(DISTINCT "user_id") FILTER (WHERE "at" >= :week)::int AS "wau",
              COUNT(DISTINCT "user_id")::int AS "mau"
         FROM active;`,
      {
        replacements: {
          activeSince: new Date(now.getTime() - 30 * DAY_MS),
          day: new Date(now.getTime() - DAY_MS),
          week: new Date(now.getTime() - 7 * DAY_MS),
        },
      }
    );
    return { ...totals, stickiness: percent(totals.dau, totals.mau), daily };
  }

  // Weekly sign-up cohorts of the last 8 weeks: how many came back in their
  // 1st..4th week after signing up; and day-1 / day-7 returns overall.
  async retention(now) {
    const cohortsSince = new Date(now.getTime() - 8 * 7 * DAY_MS);
    const [rows] = await sequelize.query(
      `WITH cohort AS (
         SELECT "id", "createdAt" AS "joined", date_trunc('week', "createdAt") AS "week"
           FROM "users" WHERE "createdAt" >= :cohortsSince
       ),
       active AS (${this.activeSql()}),
       back AS (
         SELECT DISTINCT c."id", c."week",
                FLOOR(EXTRACT(EPOCH FROM (a."at" - c."joined")) / 604800)::int AS "wk",
                FLOOR(EXTRACT(EPOCH FROM (a."at" - c."joined")) / 86400)::int AS "dd"
           FROM cohort c JOIN active a ON a."user_id" = c."id" AND a."at" > c."joined"
       )
       SELECT to_char(c."week", 'YYYY-MM-DD') AS "week",
              COUNT(DISTINCT c."id")::int AS "size",
              COUNT(DISTINCT b."id") FILTER (WHERE b."wk" = 1)::int AS "w1",
              COUNT(DISTINCT b."id") FILTER (WHERE b."wk" = 2)::int AS "w2",
              COUNT(DISTINCT b."id") FILTER (WHERE b."wk" = 3)::int AS "w3",
              COUNT(DISTINCT b."id") FILTER (WHERE b."wk" = 4)::int AS "w4"
         FROM cohort c LEFT JOIN back b ON b."id" = c."id"
        GROUP BY c."week" ORDER BY c."week";`,
      { replacements: { cohortsSince, activeSince: cohortsSince } }
    );

    // Day 1 / day 7: of those who signed up long enough ago, the share
    // active on that day after signing up.
    const [[days]] = await sequelize.query(
      `WITH cohort AS (SELECT "id", "createdAt" AS "joined" FROM "users" WHERE "createdAt" >= :cohortsSince),
       active AS (${this.activeSql()}),
       back AS (
         SELECT DISTINCT c."id", FLOOR(EXTRACT(EPOCH FROM (a."at" - c."joined")) / 86400)::int AS "dd"
           FROM cohort c JOIN active a ON a."user_id" = c."id" AND a."at" > c."joined"
       )
       SELECT (SELECT COUNT(*) FROM cohort WHERE "joined" <= :d1Before)::int AS "d1_base",
              COUNT(DISTINCT b."id") FILTER (WHERE b."dd" = 1 AND c."joined" <= :d1Before)::int AS "d1",
              (SELECT COUNT(*) FROM cohort WHERE "joined" <= :d7Before)::int AS "d7_base",
              COUNT(DISTINCT b."id") FILTER (WHERE b."dd" = 7 AND c."joined" <= :d7Before)::int AS "d7"
         FROM back b JOIN cohort c ON c."id" = b."id";`,
      {
        replacements: {
          cohortsSince,
          activeSince: cohortsSince,
          d1Before: new Date(now.getTime() - 2 * DAY_MS),
          d7Before: new Date(now.getTime() - 8 * DAY_MS),
        },
      }
    );

    return {
      day1: percent(days.d1, days.d1_base),
      day7: percent(days.d7, days.d7_base),
      cohorts: rows.map((row) => ({
        ...row,
        w1: percent(row.w1, row.size),
        w2: percent(row.w2, row.size),
        w3: percent(row.w3, row.size),
        w4: percent(row.w4, row.size),
      })),
    };
  }

  // Of the accounts created in the period: how far each got on the way to
  // the first deposit (and a second one).
  async funnel(since) {
    const [[row]] = await sequelize.query(
      `WITH cohort AS (SELECT "id" FROM "users" WHERE "createdAt" >= :since),
       ev AS (
         SELECT e."user_id", e."name" FROM "analytics_events" e
          WHERE e."user_id" IN (SELECT "id" FROM cohort)
       ),
       dep AS (
         SELECT t."user_id", COUNT(*) AS "n" FROM "transactions" t
          WHERE t."user_id" IN (SELECT "id" FROM cohort) AND t."reason" IN (:deposits) AND t."executed_at" IS NOT NULL
          GROUP BY t."user_id"
       ),
       bet AS (
         SELECT DISTINCT t."user_id" FROM "transactions" t
          WHERE t."user_id" IN (SELECT "id" FROM cohort) AND t."reason" = 'purchase'
       )
       SELECT (SELECT COUNT(*) FROM cohort)::int AS "signed_up",
              (SELECT COUNT(DISTINCT "user_id") FROM ev WHERE "name" = 'app_open')::int AS "opened",
              (SELECT COUNT(DISTINCT "user_id") FROM ev WHERE "name" = 'onboarding_finish')::int AS "onboarding",
              (SELECT COUNT(DISTINCT "user_id") FROM ev WHERE "name" = 'demo_round')::int AS "played_demo",
              (SELECT COUNT(DISTINCT "user_id") FROM ev WHERE "name" = 'deposit_open')::int AS "deposit_opened",
              (SELECT COUNT(DISTINCT "user_id") FROM ev WHERE "name" = 'deposit_submit')::int AS "deposit_submitted",
              (SELECT COUNT(*) FROM dep)::int AS "deposited",
              (SELECT COUNT(*) FROM bet)::int AS "bet_real",
              (SELECT COUNT(*) FROM dep WHERE "n" >= 2)::int AS "deposited_twice";`,
      { replacements: { since, deposits: DEPOSIT_REASONS } }
    );

    const steps = ['signed_up', 'opened', 'onboarding', 'played_demo', 'deposit_opened', 'deposit_submitted', 'deposited', 'bet_real', 'deposited_twice'];
    return steps.map((step) => ({ step, users: row[step], percent: percent(row[step], row.signed_up) }));
  }

  // Money by day: deposits, paid-out withdrawals, bets and what the games
  // kept (bets minus wins and refunds).
  async money(since) {
    const [rows] = await sequelize.query(
      `SELECT to_char(date_trunc('day', t."createdAt"), 'YYYY-MM-DD') AS "day",
              COALESCE(SUM(t."amount") FILTER (WHERE t."reason" IN (:deposits) AND t."executed_at" IS NOT NULL), 0) AS "deposited",
              COUNT(DISTINCT t."user_id") FILTER (WHERE t."reason" IN (:deposits) AND t."executed_at" IS NOT NULL)::int AS "depositors",
              COALESCE(SUM(t."amount") FILTER (WHERE t."reason" = 'withdraw' AND t."reason_data"->>'status' = 'completed'), 0) AS "withdrawn",
              COALESCE(SUM(t."amount") FILTER (WHERE t."reason" = 'purchase'), 0) AS "wagered",
              COALESCE(SUM(t."amount") FILTER (WHERE t."reason" IN ('win', 'return')), 0) AS "paid_out",
              COALESCE(SUM(t."amount") FILTER (WHERE t."reason" = 'withdraw' AND t."reason_data"->>'status' = 'completed' AND t."reason_data"->>'prize' = 'true'), 0) AS "prizes"
         FROM "transactions" t
        WHERE t."createdAt" >= :since
        GROUP BY 1 ORDER BY 1;`,
      { replacements: { since, deposits: DEPOSIT_REASONS } }
    );

    const daily = rows.map((row) => ({
      day: row.day,
      deposited: round(row.deposited),
      depositors: row.depositors,
      withdrawn: round(row.withdrawn),
      wagered: round(row.wagered),
      game_revenue: round(row.wagered - row.paid_out),
      prizes: round(row.prizes),
    }));
    const sum = (key) => round(daily.reduce((total, row) => total + row[key], 0));

    return {
      daily,
      totals: {
        deposited: sum('deposited'),
        withdrawn: sum('withdrawn'),
        wagered: sum('wagered'),
        game_revenue: sum('game_revenue'),
        prizes: sum('prizes'),
      },
    };
  }

  // The bot's messages by kind: delivered, refused (not started or blocked),
  // and how many players opened the app with the message's button.
  async bot(since) {
    const [rows] = await sequelize.query(
      `SELECT k."key",
              COUNT(*) FILTER (WHERE m."props"->>'delivered' = 'true')::int AS "delivered",
              COUNT(*) FILTER (WHERE m."props"->>'delivered' = 'false')::int AS "refused",
              (SELECT COUNT(DISTINCT o."user_id") FROM "analytics_events" o
                WHERE o."name" = 'app_open' AND o."created_at" >= :since
                  AND o."props"->>'from' = 'bot_' || k."key")::int AS "opened"
         FROM (SELECT DISTINCT "props"->>'key' AS "key" FROM "analytics_events"
                WHERE "name" = 'bot_message' AND "created_at" >= :since) k
         JOIN "analytics_events" m ON m."name" = 'bot_message' AND m."created_at" >= :since AND m."props"->>'key' = k."key"
        GROUP BY k."key" ORDER BY 2 DESC;`,
      { replacements: { since } }
    );
    return rows.map((row) => ({ ...row, open_rate: percent(row.opened, row.delivered) }));
  }

  // Every event of the period: how often, by how many players.
  async eventCounts(since) {
    const [rows] = await sequelize.query(
      `SELECT "name", "source", COUNT(*)::int AS "count", COUNT(DISTINCT "user_id")::int AS "users"
         FROM "analytics_events" WHERE "created_at" >= :since
        GROUP BY "name", "source" ORDER BY 3 DESC;`,
      { replacements: { since } }
    );
    return rows;
  }
}

module.exports = new AnalyticsService();
module.exports.CLIENT_EVENTS = CLIENT_EVENTS;
