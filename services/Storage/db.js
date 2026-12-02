const Sequelize = require("sequelize");

function sequelize(Config) {
  const sequelize = new Sequelize(
    Config.db,
    Config.user,
    Config.password,
    {
      host: Config.host,
      port: Config.port,
      dialect: "postgres",
      logging: false,
      pool: {
        max: 5,
        min: 0,
        acquire: 300000,
        idle: 10000
      },
      query: {
        timeout: 10000
      }
    }
  );

  const db = {};

  db.Sequelize = Sequelize;
  db.sequelize = sequelize;

  db.user = require("./models/user.js")(sequelize, Sequelize);
  db.role = require("./models/role.js")(sequelize, Sequelize);
  db.session = require("./models/session.js")(sequelize, Sequelize);
  db.transaction = require("./models/transaction.js")(sequelize, Sequelize);
  db.wallet = require("./models/wallet.js")(sequelize, Sequelize);
  db.referrerLink = require("./models/referrerLink.js")(sequelize, Sequelize);
  db.task = require("./models/task.js")(sequelize, Sequelize);
  db.completedTask = require("./models/completedTask.js")(sequelize, Sequelize);
  db.game = require("./models/game.js")(sequelize, Sequelize);
  db.gameLink = require("./models/gameLink.js")(sequelize, Sequelize);
  db.item = require("./models/item.js")(sequelize, Sequelize);
  db.appState = require("./models/appState.js")(sequelize, Sequelize);
  db.stockGift = require("./models/stockGift.js")(sequelize, Sequelize);
  db.marketCollection = require("./models/marketCollection.js")(sequelize, Sequelize);
  db.raffle = require("./models/raffle.js")(sequelize, Sequelize);
  db.analyticsEvent = require("./models/analyticsEvent.js")(sequelize, Sequelize);
  db.adConversion = require("./models/adConversion.js")(sequelize, Sequelize);
  db.dailyBox = require("./models/dailyBox.js")(sequelize, Sequelize);
  db.starsTopup = require("./models/starsTopup.js")(sequelize, Sequelize);
  db.depositAddress = require("./models/depositAddress.js")(sequelize, Sequelize);
  db.chainDeposit = require("./models/chainDeposit.js")(sequelize, Sequelize);
  db.marketGift = require("./models/marketGift.js")(sequelize, Sequelize);

  db.user.belongsTo(db.role, {
    foreignKey: "role_id"
  });
  db.role.hasMany(db.user, {
    foreignKey: "role_id"
  });

  db.transaction.belongsTo(db.user, {
    foreignKey: "user_id"
  });
  db.user.hasMany(db.transaction, {
    foreignKey: "user_id"
  });

  db.session.belongsTo(db.user, {
    foreignKey: "user_id"
  });
  db.user.hasMany(db.session, {
    foreignKey: "user_id"
  });

  db.wallet.belongsTo(db.user, {
    foreignKey: "user_id"
  });
  db.user.hasOne(db.wallet, {
    foreignKey: "user_id"
  });

  db.referrerLink.belongsTo(db.user, {
    foreignKey: "user_id"
  });
  db.user.hasMany(db.referrerLink, {
    foreignKey: "user_id"
  });

  db.completedTask.belongsTo(db.task, {
    foreignKey: "task_id"
  });
  db.task.hasMany(db.completedTask, {
    foreignKey: "task_id"
  });

  db.completedTask.belongsTo(db.user, {
    foreignKey: "user_id"
  });
  db.user.hasMany(db.completedTask, {
    foreignKey: "user_id"
  });

  db.gameLink.belongsTo(db.game, {
    foreignKey: "game_id"
  });
  db.game.hasMany(db.gameLink, {
    foreignKey: "game_id"
  });

  db.initial = require('./initial');

  return db;
}



module.exports = sequelize;
