// Messages from the bot (services/Notifier): the player's language, whether
// the bot can write to them, the last balance reminder, and what each draw
// has already told its players.
module.exports = {
  name: '018_bot-notifications',
  async up({ sequelize }) {
    await sequelize.query(`ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "language" VARCHAR(8);`);
    // Set when Telegram refuses a message (the bot was never started or is
    // blocked); cleared when the player writes to the bot again.
    await sequelize.query(`ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "bot_blocked_at" TIMESTAMPTZ;`);
    await sequelize.query(`ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "reminded_at" TIMESTAMPTZ;`);

    const [tables] = await sequelize.query(`SELECT to_regclass('public.raffles') AS "name";`);
    if (tables[0]?.name) {
      // Tickets each player has been told about, by user id.
      await sequelize.query(`ALTER TABLE "raffles" ADD COLUMN IF NOT EXISTS "notified_tickets" JSONB NOT NULL DEFAULT '{}'::jsonb;`);
      await sequelize.query(`ALTER TABLE "raffles" ADD COLUMN IF NOT EXISTS "reminded_at" TIMESTAMPTZ;`);
      await sequelize.query(`ALTER TABLE "raffles" ADD COLUMN IF NOT EXISTS "results_sent_at" TIMESTAMPTZ;`);
    }
  }
};
