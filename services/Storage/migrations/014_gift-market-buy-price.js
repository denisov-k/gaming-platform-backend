// The cheapest listing of a collection that can be paid in Stars. The overall
// cheapest (floor_stars) is often a TON-only listing, which the platform
// cannot buy with Stars; withdrawals are priced by this one instead.
module.exports = {
  name: '014_gift-market-buy-price',
  async up({ sequelize }) {
    await sequelize.query(`ALTER TABLE "market_collections" ADD COLUMN IF NOT EXISTS "buy_stars" INTEGER;`);
  }
};
