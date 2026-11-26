// A collectible (unique) Telegram gift held on the connected business account
// and offered to players as a withdrawal. Rows mirror what Telegram reports;
// `price` and `status` are the platform's own.
module.exports = (sequelize, Sequelize) => {
  return sequelize.define("stock_gifts", {
    // Telegram's id of the gift on the business account; used for transferGift.
    owned_gift_id: {
      type: Sequelize.STRING,
      allowNull: false,
      unique: true
    },
    // Unique name, as in https://t.me/nft/<name>.
    name: {
      type: Sequelize.STRING,
      allowNull: false
    },
    base_name: {
      type: Sequelize.STRING,
      allowNull: false
    },
    number: {
      type: Sequelize.INTEGER,
      allowNull: true
    },
    // Model / symbol / backdrop names and colours, for display.
    details: {
      type: Sequelize.JSONB,
      allowNull: false,
      defaultValue: {}
    },
    thumbnail_file_id: {
      type: Sequelize.STRING,
      allowNull: true
    },
    // Manual price in balance units, set by an admin; overrides the market
    // price. Null: use the market price.
    price: {
      type: Sequelize.DECIMAL(18, 2),
      allowNull: true,
      get() {
        const rawValue = this.getDataValue('price');
        return rawValue === null || rawValue === undefined ? null : Number(rawValue);
      }
    },
    // Price in balance units derived from the market floor; used when no
    // manual price is set. Null: no fresh market price.
    market_price: {
      type: Sequelize.DECIMAL(18, 2),
      allowNull: true,
      get() {
        const rawValue = this.getDataValue('market_price');
        return rawValue === null || rawValue === undefined ? null : Number(rawValue);
      }
    },
    market_price_ton: {
      type: Sequelize.DECIMAL(18, 4),
      allowNull: true,
      get() {
        const rawValue = this.getDataValue('market_price_ton');
        return rawValue === null || rawValue === undefined ? null : Number(rawValue);
      }
    },
    // 'model' or 'collection': which floor the market price came from.
    market_price_basis: {
      type: Sequelize.STRING,
      allowNull: true
    },
    market_price_at: {
      type: Sequelize.DATE,
      allowNull: true
    },
    // available -> reserved (withdrawal requested) -> sent (transferred);
    // gone: no longer on the business account.
    status: {
      type: Sequelize.STRING,
      allowNull: false,
      defaultValue: 'available'
    },
    reserved_transaction_id: {
      type: Sequelize.INTEGER,
      allowNull: true
    },
    can_be_transferred: {
      type: Sequelize.BOOLEAN,
      allowNull: false,
      defaultValue: false
    },
    // Stars the business account pays to transfer the gift.
    transfer_star_count: {
      type: Sequelize.INTEGER,
      allowNull: true
    },
    // Telegram does not allow a transfer before this moment.
    next_transfer_at: {
      type: Sequelize.DATE,
      allowNull: true
    }
  }, {
    indexes: [
      {
        name: 'stock_gifts_status_idx',
        fields: ['status']
      }
    ]
  });
};
