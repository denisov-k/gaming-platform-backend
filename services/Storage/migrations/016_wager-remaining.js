// Wagering before a withdrawal: a deposit by gift has to be bet (once, by
// default) before that amount can be withdrawn. users.wager_remaining is what
// is still to be bet: deposits by gift raise it, bets lower it. Without it a
// player could hand in a gift and take cash straight away, turning the
// platform into an exchange that pays more than the market.
module.exports = {
  name: '016_wager-remaining',
  async up({ sequelize }) {
    await sequelize.query(
      `ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "wager_remaining" DECIMAL(18, 2) NOT NULL DEFAULT 0;`
    );
  }
};
