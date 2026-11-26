// Market price of stock gifts (from the gift price aggregator), kept next to
// the admin's manual price. A manual price, when set, wins.
const STATEMENTS = [
  'ALTER TABLE "stock_gifts" ADD COLUMN IF NOT EXISTS "market_price" DECIMAL(18, 2);',
  'ALTER TABLE "stock_gifts" ADD COLUMN IF NOT EXISTS "market_price_ton" DECIMAL(18, 4);',
  'ALTER TABLE "stock_gifts" ADD COLUMN IF NOT EXISTS "market_price_basis" VARCHAR(255);',
  'ALTER TABLE "stock_gifts" ADD COLUMN IF NOT EXISTS "market_price_at" TIMESTAMPTZ;',
];

module.exports = {
  name: '005_gift-market-price',
  async up({ sequelize }) {
    for (const statement of STATEMENTS) {
      await sequelize.query(statement);
    }
  }
};
