// Stars paid in USDT (Fragment Stars API, services/StarsTreasury): the USDT
// price of the order beside its value in GRAM.
module.exports = {
  name: '021_stars-topups-usdt',
  async up({ sequelize }) {
    await sequelize.query(`ALTER TABLE "stars_topups" ADD COLUMN IF NOT EXISTS "usdt_cost" DECIMAL(20, 6);`);
  }
};
