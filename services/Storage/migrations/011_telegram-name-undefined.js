// Telegram sign-up used to store "First Last" even when Telegram sent no last
// name, which left "First undefined". Telegram sign-in now builds the name from
// the parts it has; this cleans up names stored before.
module.exports = {
  name: '011_telegram-name-undefined',
  async up({ sequelize }) {
    await sequelize.query(
      `UPDATE "users"
          SET "name" = NULLIF(TRIM(REGEXP_REPLACE(REGEXP_REPLACE("name", '(^|\\s)undefined(\\s|$)', ' ', 'g'), '\\s+', ' ', 'g')), '')
        WHERE "telegram_id" IS NOT NULL
          AND "name" ~ '(^|\\s)undefined(\\s|$)';`
    );
    await sequelize.query(
      `UPDATE "users" SET "name" = 'Player' WHERE "telegram_id" IS NOT NULL AND "name" IS NULL;`
    );
  }
};
