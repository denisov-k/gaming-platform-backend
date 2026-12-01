// One goal of one player reported to the ad network (services/AdConversions).
// Kept in sync with migration 024_ad-conversions.
module.exports = (sequelize, Sequelize) => {
  return sequelize.define("ad_conversions", {
    user_id: {
      type: Sequelize.INTEGER,
      primaryKey: true,
      allowNull: false,
      references: { model: 'users', key: 'id' },
      onDelete: 'CASCADE'
    },
    // 1 sign-up, 2 first round played, 3 first deposit.
    goal: {
      type: Sequelize.SMALLINT,
      primaryKey: true,
      allowNull: false
    },
    attempts: {
      type: Sequelize.INTEGER,
      allowNull: false,
      defaultValue: 0
    },
    // NULL until the network has accepted it.
    sent_at: {
      type: Sequelize.DATE,
      allowNull: true
    },
    last_error: {
      type: Sequelize.STRING(255),
      allowNull: true
    },
    updated_at: {
      type: Sequelize.DATE,
      allowNull: false,
      defaultValue: Sequelize.NOW
    }
  }, {
    timestamps: false
  });
};
