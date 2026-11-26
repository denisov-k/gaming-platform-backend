// Gift deposits and withdrawals through Telegram's gift market (see
// services/GiftMarket). Mirrors the "market_collections" and "market_gifts"
// models; idempotent.
const STATEMENTS = [
  // Collections an admin allows for deposits and withdrawals, with the
  // market's current cheapest listing.
  `CREATE TABLE IF NOT EXISTS "market_collections" (
     "id" SERIAL PRIMARY KEY,
     "gift_id" VARCHAR(32) NOT NULL UNIQUE,
     "title" VARCHAR(255) NOT NULL,
     "deposit_enabled" BOOLEAN NOT NULL DEFAULT FALSE,
     "withdraw_enabled" BOOLEAN NOT NULL DEFAULT FALSE,
     "max_stars" INTEGER,
     "floor_stars" INTEGER,
     "listings" INTEGER,
     "floor_at" TIMESTAMPTZ,
     "createdAt" TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT NOW()
   );`,
  // Collectible gifts received by the market account (deposits).
  `CREATE TABLE IF NOT EXISTS "market_gifts" (
     "id" SERIAL PRIMARY KEY,
     "msg_id" INTEGER NOT NULL UNIQUE,
     "slug" VARCHAR(255) NOT NULL,
     "gift_id" VARCHAR(32) NOT NULL,
     "title" VARCHAR(255) NOT NULL,
     "number" INTEGER,
     "details" JSONB NOT NULL DEFAULT '{}'::jsonb,
     "from_telegram_id" BIGINT,
     "user_id" INTEGER,
     "status" VARCHAR(32) NOT NULL,
     "hold_reason" VARCHAR(64),
     "credit_amount" DECIMAL(18, 2),
     "credit_stars" INTEGER,
     "deposit_transaction_id" INTEGER,
     "reserved_transaction_id" INTEGER,
     "transfer_stars" INTEGER,
     "can_transfer_at" TIMESTAMPTZ,
     "received_at" TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     "createdAt" TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT NOW()
   );`,
  'CREATE INDEX IF NOT EXISTS "market_gifts_status_gift_idx" ON "market_gifts" ("status", "gift_id");',
];

module.exports = {
  name: '013_gift-market',
  async up({ sequelize }) {
    for (const statement of STATEMENTS) {
      await sequelize.query(statement);
    }
  }
};
