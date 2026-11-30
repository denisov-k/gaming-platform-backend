// The player's Telegram @username, kept up to date at each Telegram sign-in:
// Stars withdrawals are delivered to it (Fragment sells Stars by username).
module.exports = {
  name: '022_telegram-username',
  async up({ sequelize }) {
    await sequelize.query(`ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "telegram_username" VARCHAR(64);`);
  }
};
