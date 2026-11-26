// Indexes for the ledger queries that run on every balance operation and on
// every listener tick, plus the key/value table for listener cursors.
//
// The statements are idempotent and run outside a transaction. On a large
// "transactions" table CREATE INDEX blocks writes while it builds; if that
// matters, create the same indexes by hand with CREATE INDEX CONCURRENTLY
// before running this migration and it becomes a no-op.
const STATEMENTS = [
  `CREATE TABLE IF NOT EXISTS "app_states" (
     "key" VARCHAR(255) PRIMARY KEY,
     "value" JSONB NOT NULL DEFAULT '{}'::jsonb,
     "createdAt" TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT NOW()
   );`,

  // History and reconciliation by user.
  'CREATE INDEX IF NOT EXISTS "transactions_user_id_executed_at_idx" ON "transactions" ("user_id", "executed_at");',

  // Pending deposit requests and uncollected rewards by kind.
  'CREATE INDEX IF NOT EXISTS "transactions_pending_reason_idx" ON "transactions" ("reason") WHERE "executed_at" IS NULL;',

  // Wallet listener: one lookup per incoming TON payment.
  `CREATE INDEX IF NOT EXISTS "transactions_wallet_memo_idx" ON "transactions" (("reason_data"->>'memo')) WHERE "reason" = 'deposit_wallet';`,

  // Telegram Stars: duplicate check by charge id.
  `CREATE INDEX IF NOT EXISTS "transactions_telegram_charge_idx" ON "transactions" (("reason_data"->>'telegram_payment_charge_id')) WHERE "reason" = 'deposit';`,
];

module.exports = {
  name: '003_deposit-hardening',
  async up({ sequelize }) {
    for (const statement of STATEMENTS) {
      await sequelize.query(statement);
    }
  }
};
