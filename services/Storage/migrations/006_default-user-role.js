// Accounts created through Telegram sign-in used to get no role. The profile
// endpoint then failed for them (500), and the app treated that as a sign-out.
// Gives them the regular 'user' role, as email sign-up does.
module.exports = {
  name: '006_default-user-role',
  async up({ sequelize }) {
    await sequelize.query(`
      UPDATE "users"
         SET "role_id" = (SELECT "id" FROM "roles" WHERE "name" = 'user' ORDER BY "id" LIMIT 1)
       WHERE "role_id" IS NULL
         AND EXISTS (SELECT 1 FROM "roles" WHERE "name" = 'user');
    `);
  }
};
