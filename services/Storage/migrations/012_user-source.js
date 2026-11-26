// Where a new account came from: the traffic source tag of the link the
// player opened the app with (see parseStartParam in controllers/Auth and
// services/TrafficStats). NULL for accounts without a tag.
module.exports = {
  name: '012_user-source',
  async up({ sequelize }) {
    await sequelize.query(`ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "source" VARCHAR(64);`);
    await sequelize.query(`CREATE INDEX IF NOT EXISTS "users_source_idx" ON "users" ("source");`);
  }
};
