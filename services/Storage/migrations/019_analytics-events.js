// Product analytics (services/Analytics): what players do in the apps
// (opening them, the onboarding, the top-up window...) and what the bot sends.
// Money is not duplicated here: reports read it from transactions.
module.exports = {
  name: '019_analytics-events',
  async up({ sequelize }) {
    await sequelize.query(`
      CREATE TABLE IF NOT EXISTS "analytics_events" (
        "id" BIGSERIAL PRIMARY KEY,
        "user_id" INTEGER,
        "name" VARCHAR(48) NOT NULL,
        "source" VARCHAR(16) NOT NULL,
        "props" JSONB NOT NULL DEFAULT '{}'::jsonb,
        "created_at" TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);
    await sequelize.query(
      `CREATE INDEX IF NOT EXISTS "analytics_events_name_created_idx" ON "analytics_events" ("name", "created_at");`
    );
    await sequelize.query(
      `CREATE INDEX IF NOT EXISTS "analytics_events_user_created_idx" ON "analytics_events" ("user_id", "created_at");`
    );
  }
};
