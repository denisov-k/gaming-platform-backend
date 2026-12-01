// Tells AdsGram what the players it brought went on to do, so the campaign
// statistics show sign-ups and deposits (its "goals") and it can optimise for
// them:
//   goal 1  the account was created
//   goal 2  first round played: a demo round (the game's "demo_round"
//           event, see services/Analytics) or a real bet
//   goal 3  first deposit
//
// A player counts when the link they came by carried the campaign id (the
// part of the source tag after "__", see parseStartParam in controllers/Auth)
// and its tag starts with "adsgram". Nothing in the payment code calls this:
// a timer looks for goals that are reached and not reported yet, so a failed
// request is simply tried again later, and each goal is sent once.
const Storage = require('../Storage');
const Audit = require('../Audit');

const sequelize = Storage.db.sequelize;

const TICK_MS = 60_000;
const REQUEST_TIMEOUT_MS = 10_000;
const BATCH = 50;
// A goal that keeps failing is tried again 10, 20, 30... minutes later and
// given up after this many attempts.
const MAX_ATTEMPTS = 6;
const RETRY_STEP_MINUTES = 10;
// Players who came longer ago than this are not reported any more.
const WINDOW_DAYS = 90;
// What counts as a deposit (controllers/Transactions).
const DEPOSIT_REASONS = ['deposit', 'deposit_wallet', 'deposit_cryptobot', 'deposit_gift', 'deposit_chain'];

function settings() {
  return require('../Config').data.adsgram;
}

class AdConversionsService {
  constructor() {
    this.timer = null;
    this.running = false;
  }

  start() {
    if (!settings().token || this.timer) return false;
    const run = () => this.tick().catch((error) => {
      Audit.log('ad_conversions.tick.failed', null, { error: error.message || String(error) });
    });
    this.timer = setInterval(run, TICK_MS);
    this.timer.unref?.();
    run();
    return true;
  }

  // Goals reached and not reported yet, oldest players first.
  async pending() {
    const [rows] = await sequelize.query(
      `SELECT u."id" AS "user_id", u."telegram_id", u."ad_campaign_id", g."goal"
         FROM "users" u
        CROSS JOIN (VALUES (1), (2), (3)) AS g("goal")
        CROSS JOIN LATERAL (
          SELECT EXISTS (SELECT 1 FROM "analytics_events" e
                          WHERE e."user_id" = u."id" AND e."name" = 'demo_round')
                 OR EXISTS (SELECT 1 FROM "transactions" t
                             WHERE t."user_id" = u."id" AND t."type" = 'decrease'
                               AND t."reason" = 'purchase' AND t."executed_at" IS NOT NULL) AS "played",
                 EXISTS (SELECT 1 FROM "transactions" t
                          WHERE t."user_id" = u."id" AND t."type" = 'increase'
                            AND t."reason" IN (:depositReasons) AND t."executed_at" IS NOT NULL) AS "deposited"
        ) d
         LEFT JOIN "ad_conversions" c ON c."user_id" = u."id" AND c."goal" = g."goal"
        WHERE u."ad_campaign_id" IS NOT NULL
          AND u."source" LIKE 'adsgram%'
          AND u."telegram_id" IS NOT NULL
          AND u."createdAt" >= now() - make_interval(days => :windowDays)
          AND (g."goal" = 1 OR (g."goal" = 2 AND d."played") OR (g."goal" = 3 AND d."deposited"))
          AND (c."user_id" IS NULL OR (
                c."sent_at" IS NULL AND c."attempts" < :maxAttempts
                AND c."updated_at" <= now() - make_interval(mins => c."attempts" * :retryStep)))
        ORDER BY u."id", g."goal"
        LIMIT :batch`,
      {
        replacements: {
          depositReasons: DEPOSIT_REASONS,
          windowDays: WINDOW_DAYS,
          maxAttempts: MAX_ATTEMPTS,
          retryStep: RETRY_STEP_MINUTES,
          batch: BATCH,
        },
      }
    );
    return rows;
  }

  // One request to AdsGram; resolves with the HTTP status. Tests replace it.
  async request({ telegramId, campaignId, goal }) {
    const { token, apiBaseUrl } = settings();
    const query = new URLSearchParams({
      token, tgid: String(telegramId), goaltype: String(goal), campaignid: String(campaignId),
    });
    const response = await fetch(`${apiBaseUrl}/confirm_conversion?${query}`, {
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    return response.status;
  }

  async record({ userId, goal, error }) {
    await sequelize.query(
      `INSERT INTO "ad_conversions" ("user_id", "goal", "attempts", "sent_at", "last_error", "updated_at")
       VALUES (:userId, :goal, 1, :sentAt, :error, now())
       ON CONFLICT ("user_id", "goal") DO UPDATE
         SET "attempts" = "ad_conversions"."attempts" + 1,
             "sent_at" = EXCLUDED."sent_at",
             "last_error" = EXCLUDED."last_error",
             "updated_at" = now()`,
      { replacements: { userId, goal, sentAt: error ? null : new Date(), error: error ? String(error).slice(0, 255) : null } }
    );
  }

  // Reports what is due; returns how many goals were sent.
  async tick() {
    if (!settings().token || this.running) return 0;
    this.running = true;
    let sent = 0;
    try {
      // A player whose goal failed waits with the later goals too, so they
      // arrive in order.
      const failedUsers = new Set();
      for (const row of await this.pending()) {
        if (failedUsers.has(row.user_id)) continue;
        let error = null;
        try {
          const status = await this.request({
            telegramId: row.telegram_id, campaignId: row.ad_campaign_id, goal: row.goal,
          });
          if (status !== 200) error = `HTTP ${status}`;
        } catch (requestError) {
          // The request address holds the token: only the kind of failure is kept.
          error = requestError?.name === 'TimeoutError' ? 'timeout' : 'request failed';
        }
        await this.record({ userId: row.user_id, goal: row.goal, error });
        if (error) {
          failedUsers.add(row.user_id);
          Audit.log('ad_conversions.send.failed', null, { userId: row.user_id, goal: row.goal, error });
        } else {
          sent += 1;
        }
      }
    } finally {
      this.running = false;
    }
    return sent;
  }
}

module.exports = new AdConversionsService();
