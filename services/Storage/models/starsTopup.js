// A purchase of Stars for the gift market account (services/StarsTreasury).
// Kept in sync with migrations 020_stars-topups and 021_stars-topups-usdt.
//
// status: quoted (priced, not paid) -> paying -> success | failed |
// unknown (sent, outcome not confirmed: never paid again automatically) |
// expired (the price ran out before it was paid).
module.exports = (sequelize, Sequelize) => {
  return sequelize.define("stars_topups", {
    stars: { type: Sequelize.INTEGER, allowNull: false },
    recipient: { type: Sequelize.STRING(64), allowNull: false },
    status: { type: Sequelize.STRING(16), allowNull: false, defaultValue: 'quoted' },
    provider: { type: Sequelize.STRING(32), allowNull: false, defaultValue: 'fragment-api' },
    provider_order_id: { type: Sequelize.STRING(64), allowNull: true },
    idempotency_key: { type: Sequelize.STRING(64), allowNull: false, unique: true },
    // The order's value in GRAM (for the limits), and its price in USDT when
    // paid in USDT.
    ton_cost: { type: Sequelize.DECIMAL(20, 9), allowNull: true },
    usdt_cost: { type: Sequelize.DECIMAL(20, 6), allowNull: true },
    valid_until: { type: Sequelize.DATE, allowNull: true },
    // The payment request as the service sent it (checked before signing).
    payment: { type: Sequelize.JSONB, allowNull: true },
    tx_hash: { type: Sequelize.STRING(128), allowNull: true },
    stars_before: { type: Sequelize.INTEGER, allowNull: true },
    stars_after: { type: Sequelize.INTEGER, allowNull: true },
    error: { type: Sequelize.TEXT, allowNull: true },
    requested_by: { type: Sequelize.INTEGER, allowNull: true },
    paid_by: { type: Sequelize.INTEGER, allowNull: true },
    paid_at: { type: Sequelize.DATE, allowNull: true },
  });
};
