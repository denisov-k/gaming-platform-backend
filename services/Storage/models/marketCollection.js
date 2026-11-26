// A collection of collectible Telegram gifts that players may deposit or
// withdraw through Telegram's gift market (services/GiftMarket). Kept in sync
// with migration 013_gift-market.
module.exports = (sequelize, Sequelize) => {
  return sequelize.define("market_collections", {
    // Telegram's id of the regular gift the collectibles were upgraded from.
    gift_id: {
      type: Sequelize.STRING(32),
      allowNull: false,
      unique: true
    },
    title: {
      type: Sequelize.STRING,
      allowNull: false
    },
    deposit_enabled: {
      type: Sequelize.BOOLEAN,
      allowNull: false,
      defaultValue: false
    },
    withdraw_enabled: {
      type: Sequelize.BOOLEAN,
      allowNull: false,
      defaultValue: false
    },
    // Above this market price (Stars) the collection is neither credited
    // automatically nor offered. Null: no cap.
    max_stars: {
      type: Sequelize.INTEGER,
      allowNull: true
    },
    // The cheapest listing on the market (Stars; often one that takes TON
    // only), how many are listed, and when it was read. Deposits are
    // credited by it.
    floor_stars: {
      type: Sequelize.INTEGER,
      allowNull: true
    },
    // The cheapest listing that can be paid in Stars (migration 014):
    // withdrawals are priced and bought by it.
    buy_stars: {
      type: Sequelize.INTEGER,
      allowNull: true
    },
    listings: {
      type: Sequelize.INTEGER,
      allowNull: true
    },
    // A listing whose model is the collection's picture (migration 015).
    picture_slug: {
      type: Sequelize.STRING,
      allowNull: true
    },
    floor_at: {
      type: Sequelize.DATE,
      allowNull: true
    }
  });
};
