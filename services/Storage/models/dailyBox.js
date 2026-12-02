// A box of the day a player opened (controllers/DailyBox).
// Kept in sync with migration 026_daily-box.
module.exports = (sequelize, Sequelize) => {
  return sequelize.define("daily_boxes", {
    id: {
      type: Sequelize.INTEGER,
      primaryKey: true,
      autoIncrement: true
    },
    user_id: {
      type: Sequelize.INTEGER,
      allowNull: false,
      references: { model: 'users', key: 'id' },
      onDelete: 'CASCADE'
    },
    // The calendar day in the service's time zone.
    day: {
      type: Sequelize.DATEONLY,
      allowNull: false
    },
    // "money": prize_value in balance units.
    prize_type: {
      type: Sequelize.STRING(16),
      allowNull: false
    },
    prize_value: {
      type: Sequelize.DECIMAL(18, 2),
      allowNull: false,
      defaultValue: 0
    },
    created_at: {
      type: Sequelize.DATE,
      allowNull: false,
      defaultValue: Sequelize.NOW
    }
  }, {
    timestamps: false,
    indexes: [
      { unique: true, fields: ['user_id', 'day'], name: 'daily_boxes_user_day_unique' }
    ]
  });
};
