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
  db.session = require("./models/session.js")(sequelize, Sequelize);
  db.transaction = require("./models/transaction.js")(sequelize, Sequelize);
  db.wallet = require("./models/wallet.js")(sequelize, Sequelize);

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
  db.user.hasOne(db.session, {
    foreignKey: "user_id"
  });

  db.initial = require('./initial');

  return db;
}



module.exports = sequelize;