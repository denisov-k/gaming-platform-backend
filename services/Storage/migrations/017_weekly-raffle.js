// Weekly prize draw for inviting friends (services/Raffle, models/raffle).
module.exports = {
  name: '017_weekly-raffle',
  async up({ sequelize }) {
    await sequelize.query(`
      CREATE TABLE IF NOT EXISTS "raffles" (
        "id" SERIAL PRIMARY KEY,
        "draw_at" TIMESTAMPTZ NOT NULL UNIQUE,
        "tickets_from" TIMESTAMPTZ,
        "status" VARCHAR(16) NOT NULL DEFAULT 'open',
        "prize_gift_id" VARCHAR(64) NOT NULL,
        "prize_name" VARCHAR(255),
        "min_tickets" INTEGER NOT NULL,
        "friend_min_wager" DECIMAL(18, 2) NOT NULL,
        "total_tickets" INTEGER,
        "winner_user_id" INTEGER,
        "winner_tickets" INTEGER,
        "prize_request_id" INTEGER,
        "drawn_at" TIMESTAMPTZ,
        "createdAt" TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);
    // Tickets are counted from the invited players: by inviter and sign-up time.
    await sequelize.query(
      `CREATE INDEX IF NOT EXISTS "users_referrer_created_idx" ON "users" ("referrer_id", "createdAt");`
    );
  }
};
