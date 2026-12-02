// A promo task for letting the bot write to the player (controllers/Tasks,
// type "bot_messages"): players who open the app from a link never start the
// bot, so it cannot remind them of anything until they allow it.
//
// Added only where the subscription task exists, so a database with its own
// set of tasks is left alone. The link is not used for this type.
const REWARD = '0.10';

module.exports = {
  name: '025_bot-messages-task',
  async up({ sequelize }) {
    // A new enum value cannot be used in the transaction that adds it, so
    // the two statements run on their own.
    await sequelize.query(`ALTER TYPE "enum_tasks_type" ADD VALUE IF NOT EXISTS 'bot_messages';`);
    await sequelize.query(
      `INSERT INTO "tasks" ("name", "link", "reward", "type", "createdAt", "updatedAt")
       SELECT 'Allow messages from the bot', '', :reward, 'bot_messages', NOW(), NOW()
        WHERE EXISTS (SELECT 1 FROM "tasks" WHERE "type" = 'telegram')
          AND NOT EXISTS (SELECT 1 FROM "tasks" WHERE "type" = 'bot_messages');`,
      { replacements: { reward: REWARD } }
    );
  }
};
