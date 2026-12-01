// Advertising details of the link an account was created from (the part of
// the source tag after "__", see parseStartParam in controllers/Auth), and
// the conversions reported back to the ad network (services/AdConversions):
// one row per account and goal, sent at most once.
module.exports = {
  name: '024_ad-conversions',
  async up({ sequelize }) {
    await sequelize.query(`ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "ad_campaign_id" VARCHAR(16);`);
    await sequelize.query(`ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "ad_banner_id" VARCHAR(32);`);
    await sequelize.query(`ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "ad_publisher_id" VARCHAR(32);`);
    await sequelize.query(
      `CREATE INDEX IF NOT EXISTS "users_ad_campaign_idx" ON "users" ("ad_campaign_id") WHERE "ad_campaign_id" IS NOT NULL;`
    );
    await sequelize.query(`
      CREATE TABLE IF NOT EXISTS "ad_conversions" (
        "user_id" INTEGER NOT NULL REFERENCES "users" ("id") ON DELETE CASCADE,
        "goal" SMALLINT NOT NULL,
        "attempts" INTEGER NOT NULL DEFAULT 0,
        "sent_at" TIMESTAMPTZ,
        "last_error" VARCHAR(255),
        "updated_at" TIMESTAMPTZ NOT NULL DEFAULT now(),
        PRIMARY KEY ("user_id", "goal")
      );
    `);
  }
};
