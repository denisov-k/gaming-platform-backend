// The subscription task pointed at a placeholder channel (t.me/kepka_tv).
// It now points at the platform's own channel, where the bot is an
// administrator and can check subscriptions. Completions of the old task stay.
module.exports = {
  name: '009_gg-platform-channel',
  async up({ sequelize }) {
    await sequelize.query(
      `UPDATE "tasks"
          SET "link" = 'https://t.me/gg_platform', "updatedAt" = NOW()
        WHERE "link" = 'https://t.me/kepka_tv';`
    );
  }
};
