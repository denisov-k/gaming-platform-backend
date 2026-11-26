// Promo tasks: only the Telegram channel subscription stays, with a realistic
// reward. Its reward was 100 balance units (= $100), the same as the sign-up
// bonus. Rewards already paid for removed tasks stay on players' balances.
//
// Runs only if the subscription task exists, so a database with a different
// set of tasks is left alone.
const SUBSCRIPTION_LINK = 'https://t.me/kepka_tv';
const SUBSCRIPTION_REWARD = '0.25';

module.exports = {
  name: '007_single-telegram-task',
  async up({ sequelize }) {
    const transaction = await sequelize.transaction();

    try {
      const [rows] = await sequelize.query(
        'SELECT "id" FROM "tasks" WHERE "link" = :link ORDER BY "id" LIMIT 1;',
        { replacements: { link: SUBSCRIPTION_LINK }, transaction }
      );

      if (rows.length === 0) {
        await transaction.commit();
        return;
      }

      const keepId = rows[0].id;

      await sequelize.query(
        'DELETE FROM "completed_tasks" WHERE "task_id" <> :keepId;',
        { replacements: { keepId }, transaction }
      );
      await sequelize.query(
        'DELETE FROM "tasks" WHERE "id" <> :keepId;',
        { replacements: { keepId }, transaction }
      );
      await sequelize.query(
        'UPDATE "tasks" SET "reward" = :reward, "updatedAt" = NOW() WHERE "id" = :keepId;',
        { replacements: { keepId, reward: SUBSCRIPTION_REWARD }, transaction }
      );

      await transaction.commit();
    } catch (error) {
      await transaction.rollback();
      throw error;
    }
  }
};
