// USDT paid straight to a blockchain address (services/ChainDeposits): each
// player's permanent address per network, and every payment seen on it.
module.exports = {
  name: '023_chain-deposits',
  async up({ sequelize }) {
    await sequelize.query(`
      CREATE TABLE IF NOT EXISTS "deposit_addresses" (
        "id" SERIAL PRIMARY KEY,
        "user_id" INTEGER NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
        "network" VARCHAR(16) NOT NULL,
        "provider" VARCHAR(32) NOT NULL,
        "address" VARCHAR(128) NOT NULL,
        "derivation_index" INTEGER,
        "external_id" VARCHAR(128),
        "createdAt" TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE ("user_id", "network"),
        UNIQUE ("network", "address")
      );
    `);
    await sequelize.query(`
      CREATE TABLE IF NOT EXISTS "chain_deposits" (
        "id" SERIAL PRIMARY KEY,
        "network" VARCHAR(16) NOT NULL,
        "provider" VARCHAR(32) NOT NULL,
        "tx_hash" VARCHAR(128) NOT NULL,
        "log_index" INTEGER NOT NULL DEFAULT 0,
        "address" VARCHAR(128) NOT NULL,
        "user_id" INTEGER NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
        "token" VARCHAR(16) NOT NULL,
        "amount" DECIMAL(30, 6) NOT NULL,
        "block_number" BIGINT,
        "status" VARCHAR(16) NOT NULL DEFAULT 'pending',
        "transaction_id" INTEGER,
        "createdAt" TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE ("network", "tx_hash", "log_index")
      );
    `);
    await sequelize.query(`CREATE INDEX IF NOT EXISTS "chain_deposits_user_status" ON "chain_deposits" ("user_id", "network", "status");`);
  }
};
