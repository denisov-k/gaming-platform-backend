const Storage = require("../../services/Storage");
const Transactions = require("../Transactions");
const Task = Storage.db.task;
const CompletedTask = Storage.db.completedTask;
const AppError = require("../../services/HttpError");

class TaskController {

  async getTasks(userId) {
    const tasks = await Task.findAll();
    const completedTasks = await CompletedTask.findAll({
      where: {
        user_id: userId
      }
    });

    return tasks.map(task => { return {
      id: task.id,
      name: task.name,
      link: task.link,
      reward: task.reward,
      type: task.type,
      completed: completedTasks.some(completedTask => completedTask.task_id === task.id),
    }})
  }
  async complete(userId, taskId) {
    const completedTask = await CompletedTask.findOne({
      where: {
        user_id: userId,
        task_id: taskId
      }
    });

    if (completedTask)
      throw AppError.conflict('Task already completed');

    const task = await Task.findOne({
      where: {
        id: taskId
      }
    });

    if (!task) {
      throw AppError.notFound('Task not found');
    }

    await CompletedTask.create({
      user_id: userId,
      task_id: taskId
    });

    await Transactions.increase(userId, task.reward, 'task', {}, true);
  }
}

module.exports = new TaskController();
