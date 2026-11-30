// Stars bought for the gift market account through Fragment API
// (services/StarsTreasury): one row per order, from the price to the result.
module.exports = {
  name: '020_stars-topups',
  async up({ sequelize }) {
    await sequelize.query(`
      CREATE TABLE IF NOT EXISTS "stars_topups" (
        "id" SERIAL PRIMARY KEY,
        "stars" INTEGER NOT NULL,
        "recipient" VARCHAR(64) NOT NULL,
        "status" VARCHAR(16) NOT NULL DEFAULT 'quoted',
        "provider" VARCHAR(32) NOT NULL DEFAULT 'fragment-api',
        "provider_order_id" VARCHAR(64),
        "idempotency_key" VARCHAR(64) NOT NULL UNIQUE,
        "ton_cost" DECIMAL(20, 9),
        "valid_until" TIMESTAMPTZ,
        "payment" JSONB,
        "tx_hash" VARCHAR(128),
        "stars_before" INTEGER,
        "stars_after" INTEGER,
        "error" TEXT,
        "requested_by" INTEGER,
        "paid_by" INTEGER,
        "paid_at" TIMESTAMPTZ,
        "createdAt" TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);
  }
};
