const { createMoneyColumn } = require("./helpers");

module.exports = (sequelize, Sequelize) => {
  return sequelize.define("users", {
    name: {
      type: Sequelize.STRING,
      allowNull: true
    },
    email: {
      type: Sequelize.STRING,
      allowNull: true,
      unique: true,
      validate: {
        isEmail: true
      }
    },
    photo_url: {
      type: Sequelize.STRING,
      allowNull: true
    },
    password_hash: {
      type: Sequelize.STRING,
      allowNull: true
    },
    telegram_id: {
      type: Sequelize.BIGINT,
      allowNull: true,
      unique: true
    },
    referrer_id: {
      type: Sequelize.INTEGER,
      allowNull: true
    },
    // Traffic source tag of the link the account was created from; added by
    // migration 012_user-source. Reported by services/TrafficStats.
    source: {
      type: Sequelize.STRING(64),
      allowNull: true
    },
    // What the ad network's link said about itself; added by migration
    // 024_ad-conversions. Used by services/AdConversions.
    ad_campaign_id: {
      type: Sequelize.STRING(16),
      allowNull: true
    },
    ad_banner_id: {
      type: Sequelize.STRING(32),
      allowNull: true
    },
    ad_publisher_id: {
      type: Sequelize.STRING(32),
      allowNull: true
    },
    balance: createMoneyColumn('balance', Sequelize),
    unclaimed_balance: createMoneyColumn('unclaimed_balance', Sequelize),
    // Still to be bet before the whole balance can be withdrawn (deposits by
    // gift raise it, bets lower it; migration 016).
    wager_remaining: createMoneyColumn('wager_remaining', Sequelize),
    rakeback: {
      type: Sequelize.INTEGER,
      allowNull: false,
      defaultValue: 0
    },
    agency: {
      type: Sequelize.INTEGER,
      allowNull: false,
      defaultValue: 0
    },
    // Bot messages (migration 018, services/Notifier): the interface
    // language ("ru", "en", "uk", "uz"), when Telegram last refused a message (the bot
    // was not started or is blocked), the last balance reminder.
    language: {
      type: Sequelize.STRING(8),
      allowNull: true
    },
    bot_blocked_at: {
      type: Sequelize.DATE,
      allowNull: true
    },
    reminded_at: {
      type: Sequelize.DATE,
      allowNull: true
    },
    // The day the bot last reminded the player of the box of the day
    // (migration 026).
    box_reminded_on: {
      type: Sequelize.DATEONLY,
      allowNull: true
    },
    // The Telegram @username (without "@"), from the last Telegram sign-in
    // (migration 022): Stars withdrawals go to it.
    telegram_username: {
      type: Sequelize.STRING(64),
      allowNull: true
    }
  });
};
