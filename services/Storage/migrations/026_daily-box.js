// The box of the day (controllers/DailyBox): one row per player and day, what
// was in it. The day is the calendar day in the service's time zone (see
// dailyBox.utcOffsetHours in services/Config), so the unique pair is what
// allows one box a day, whatever arrives at the same moment.
// users.box_reminded_on: the day the bot last reminded the player of the box
// (services/Notifier), so that it is once a day.
module.exports = {
  name: '026_daily-box',
  async up({ sequelize }) {
    await sequelize.query(`
      CREATE TABLE IF NOT EXISTS "daily_boxes" (
        "id" SERIAL PRIMARY KEY,
        "user_id" INTEGER NOT NULL REFERENCES "users" ("id") ON DELETE CASCADE,
        "day" DATE NOT NULL,
        "prize_type" VARCHAR(16) NOT NULL,
        "prize_value" DECIMAL(18, 2) NOT NULL DEFAULT 0,
        "created_at" TIMESTAMPTZ NOT NULL DEFAULT now(),
        CONSTRAINT "daily_boxes_user_day_unique" UNIQUE ("user_id", "day")
      );
    `);
    await sequelize.query(`ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "box_reminded_on" DATE;`);
  }
};
