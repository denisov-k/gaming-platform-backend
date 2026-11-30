// One product event (services/Analytics). Kept in sync with migration
// 019_analytics-events.
module.exports = (sequelize, Sequelize) => {
  return sequelize.define("analytics_events", {
    id: {
      type: Sequelize.BIGINT,
      primaryKey: true,
      autoIncrement: true
    },
    user_id: {
      type: Sequelize.INTEGER,
      allowNull: true
    },
    name: {
      type: Sequelize.STRING(48),
      allowNull: false
    },
    // platform (the app), crash (the game), server, bot.
    source: {
      type: Sequelize.STRING(16),
      allowNull: false
    },
    props: {
      type: Sequelize.JSONB,
      allowNull: false,
      defaultValue: {}
    },
    created_at: {
      type: Sequelize.DATE,
      allowNull: false,
      defaultValue: Sequelize.NOW
    }
  }, {
    timestamps: false,
    indexes: [
      { name: 'analytics_events_name_created_idx', fields: ['name', 'created_at'] },
      { name: 'analytics_events_user_created_idx', fields: ['user_id', 'created_at'] }
    ]
  });
};
