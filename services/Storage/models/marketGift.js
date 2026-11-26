// A collectible gift a player sent to the market account (a deposit). It
// stays there until a withdrawal passes it on. Kept in sync with migration
// 013_gift-market.
//
// status:
//   credited  the sender's balance was credited; the gift can be passed on
//   held      not credited (unknown sender, collection not accepted, price
//             unknown or above the cap): an admin decides
//   reserved  promised to a withdrawal request
//   sent      passed on to a player
//   gone      no longer on the account
module.exports = (sequelize, Sequelize) => {
  return sequelize.define("market_gifts", {
    // Id of the service message the gift arrived with, in the chat with the
    // sender: Telegram's handle for passing the gift on.
    msg_id: {
      type: Sequelize.INTEGER,
      allowNull: false,
      unique: true
    },
    // As in https://t.me/nft/<slug>.
    slug: {
      type: Sequelize.STRING,
      allowNull: false
    },
    gift_id: {
      type: Sequelize.STRING(32),
      allowNull: false
    },
    title: {
      type: Sequelize.STRING,
      allowNull: false
    },
    number: {
      type: Sequelize.INTEGER,
      allowNull: true
    },
    // Model, backdrop and symbol names.
    details: {
      type: Sequelize.JSONB,
      allowNull: false,
      defaultValue: {}
    },
    from_telegram_id: {
      type: Sequelize.BIGINT,
      allowNull: true,
      get() {
        const rawValue = this.getDataValue('from_telegram_id');
        return rawValue === null || rawValue === undefined ? null : Number(rawValue);
      }
    },
    // The platform account credited for it.
    user_id: {
      type: Sequelize.INTEGER,
      allowNull: true
    },
    status: {
      type: Sequelize.STRING(32),
      allowNull: false
    },
    // Why a gift is held: unknown_sender, collection_not_accepted,
    // no_price, above_cap.
    hold_reason: {
      type: Sequelize.STRING(64),
      allowNull: true
    },
    credit_amount: {
      type: Sequelize.DECIMAL(18, 2),
      allowNull: true,
      get() {
        const rawValue = this.getDataValue('credit_amount');
        return rawValue === null || rawValue === undefined ? null : Number(rawValue);
      }
    },
    // The market price (Stars) the credit was worked out from.
    credit_stars: {
      type: Sequelize.INTEGER,
      allowNull: true
    },
    deposit_transaction_id: {
      type: Sequelize.INTEGER,
      allowNull: true
    },
    reserved_transaction_id: {
      type: Sequelize.INTEGER,
      allowNull: true
    },
    // Stars Telegram charges to pass the gift on, and the earliest moment it
    // allows that.
    transfer_stars: {
      type: Sequelize.INTEGER,
      allowNull: true
    },
    can_transfer_at: {
      type: Sequelize.DATE,
      allowNull: true
    },
    received_at: {
      type: Sequelize.DATE,
      allowNull: false,
      defaultValue: Sequelize.NOW
    }
  }, {
    indexes: [
      {
        name: 'market_gifts_status_gift_idx',
        fields: ['status', 'gift_id']
      }
    ]
  });
};
