// Game servers tag every bet, win and refund with a reference
// ("crash:bet:<play id>") so that a retried request is applied once. The index
// makes the lookup fast and keeps a reference unique even if two requests race.
module.exports = {
  name: '010_game-transaction-reference',
  async up({ sequelize }) {
    await sequelize.query(
      `CREATE UNIQUE INDEX IF NOT EXISTS "transactions_reference_unique_idx"
         ON "transactions" (("reason_data"->>'reference'))
         WHERE ("reason_data"->>'reference') IS NOT NULL;`
    );
  }
};
