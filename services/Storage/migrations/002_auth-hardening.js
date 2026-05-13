module.exports = {
  name: '002_auth-hardening',
  async up({ sequelize }) {
    const transaction = await sequelize.transaction();

    try {
      await sequelize.query(
        'DELETE FROM "sessions" WHERE "token" IS NULL;',
        { transaction }
      );
      await sequelize.query(
        'DELETE FROM "sessions" a USING "sessions" b WHERE a."id" < b."id" AND a."token" = b."token";',
        { transaction }
      );
      await sequelize.query(
        'DELETE FROM "users" a USING "users" b WHERE a."id" < b."id" AND a."email" IS NOT NULL AND b."email" IS NOT NULL AND LOWER(a."email") = LOWER(b."email");',
        { transaction }
      );
      await sequelize.query(
        'DELETE FROM "users" a USING "users" b WHERE a."id" < b."id" AND a."telegram_id" IS NOT NULL AND a."telegram_id" = b."telegram_id";',
        { transaction }
      );

      await sequelize.query(
        'ALTER TABLE "sessions" ALTER COLUMN "token" SET NOT NULL;',
        { transaction }
      );
      await sequelize.query(
        'ALTER TABLE "sessions" ALTER COLUMN "expires_at" SET NOT NULL;',
        { transaction }
      );
      await sequelize.query(
        'CREATE UNIQUE INDEX IF NOT EXISTS "sessions_token_unique_idx" ON "sessions" ("token");',
        { transaction }
      );
      await sequelize.query(
        'CREATE UNIQUE INDEX IF NOT EXISTS "users_email_unique_idx" ON "users" (LOWER("email")) WHERE "email" IS NOT NULL;',
        { transaction }
      );
      await sequelize.query(
        'CREATE UNIQUE INDEX IF NOT EXISTS "users_telegram_id_unique_idx" ON "users" ("telegram_id") WHERE "telegram_id" IS NOT NULL;',
        { transaction }
      );

      await transaction.commit();
    } catch (error) {
      await transaction.rollback();
      throw error;
    }
  }
};
