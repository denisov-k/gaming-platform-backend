// Stock of collectible Telegram gifts that can be paid out as withdrawals.
// Mirrors the "stock_gifts" model; idempotent.
const STATEMENTS = [
  `CREATE TABLE IF NOT EXISTS "stock_gifts" (
     "id" SERIAL PRIMARY KEY,
     "owned_gift_id" VARCHAR(255) NOT NULL UNIQUE,
     "name" VARCHAR(255) NOT NULL,
     "base_name" VARCHAR(255) NOT NULL,
     "number" INTEGER,
     "details" JSONB NOT NULL DEFAULT '{}'::jsonb,
     "thumbnail_file_id" VARCHAR(255),
     "price" DECIMAL(18, 2),
     "status" VARCHAR(255) NOT NULL DEFAULT 'available',
     "reserved_transaction_id" INTEGER,
     "can_be_transferred" BOOLEAN NOT NULL DEFAULT FALSE,
     "transfer_star_count" INTEGER,
     "next_transfer_at" TIMESTAMPTZ,
     "createdAt" TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT NOW()
   );`,
  'CREATE INDEX IF NOT EXISTS "stock_gifts_status_idx" ON "stock_gifts" ("status");',
];

module.exports = {
  name: '004_gift-stock',
  async up({ sequelize }) {
    for (const statement of STATEMENTS) {
      await sequelize.query(statement);
    }
  }
};
