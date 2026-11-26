// A listing of the collection whose model shows as the collection's picture
// in the withdrawal list. Saved by the background price pass, so the picture
// costs no extra request to the market.
module.exports = {
  name: '015_gift-market-picture',
  async up({ sequelize }) {
    await sequelize.query(`ALTER TABLE "market_collections" ADD COLUMN IF NOT EXISTS "picture_slug" VARCHAR(255);`);
  }
};
