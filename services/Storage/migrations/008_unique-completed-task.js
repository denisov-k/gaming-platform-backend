// A task can be completed (and rewarded) once per user. Duplicates from
// parallel requests are removed first, keeping the earliest completion.
module.exports = {
  name: '008_unique-completed-task',
  async up({ sequelize }) {
    const transaction = await sequelize.transaction();

    try {
      await sequelize.query(
        `DELETE FROM "completed_tasks" a
          USING "completed_tasks" b
          WHERE a."user_id" = b."user_id"
            AND a."task_id" = b."task_id"
            AND a."id" > b."id";`,
        { transaction }
      );
      await sequelize.query(
        `CREATE UNIQUE INDEX IF NOT EXISTS "completed_tasks_user_task_unique_idx"
           ON "completed_tasks" ("user_id", "task_id")
           WHERE "user_id" IS NOT NULL AND "task_id" IS NOT NULL;`,
        { transaction }
      );

      await transaction.commit();
    } catch (error) {
      await transaction.rollback();
      throw error;
    }
  }
};
