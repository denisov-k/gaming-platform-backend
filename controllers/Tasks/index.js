const Storage = require("../../services/Storage");
const Transactions = require("../Transactions");
const Task = Storage.db.task;
const CompletedTask = Storage.db.completedTask;
const User = Storage.db.user;
const sequelize = Storage.db.sequelize;
const AppError = require("../../services/HttpError");
const Audit = require("../../services/Audit");

// Member statuses that count as subscribed. "restricted" counts only while
// the user is still in the chat (is_member).
const SUBSCRIBED_STATUSES = new Set(['creator', 'administrator', 'member']);

// Telegram's answers that mean "this user is not in the chat".
const NOT_A_MEMBER_ERRORS = /user not found|participant_id_invalid|member not found|user_not_participant/i;

// Telegram's answers that mean "the bot may not write to this user": never
// started, or blocked.
const CANNOT_WRITE_ERRORS = /bot was blocked|can't initiate|chat not found|user is deactivated|forbidden/i;

// Error codes the app shows its own messages for (see the Tasks component).
function taskError(factory, message, code) {
  return AppError[factory](message, [{ path: 'code', message: code }]);
}

// "https://t.me/kepka_tv" -> "@kepka_tv". Invite links (t.me/+...) have no
// public username and cannot be checked this way.
function channelFromLink(link) {
  const match = String(link || '').trim().match(/^https?:\/\/(?:t\.me|telegram\.me)\/([A-Za-z][A-Za-z0-9_]{3,})\/?$/i);
  return match ? `@${match[1]}` : null;
}

class TaskController {

  async getTasks(userId) {
    const tasks = await Task.findAll({
      order: [['id', 'ASC']]
    });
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
    const task = await Task.findOne({
      where: {
        id: taskId
      }
    });

    if (!task) {
      throw AppError.notFound('Task not found');
    }

    const user = await User.findOne({
      where: {
        id: userId
      }
    });

    if (!user) {
      throw AppError.notFound('User not found');
    }

    // Checked before any database lock: it is a call to Telegram.
    if (task.type === 'telegram') {
      await this.verifyTelegramSubscription(user, task);
    }

    if (task.type === 'bot_messages') {
      await this.verifyBotMayWrite(user, task);
    }

    // One reward per task and user, even for parallel requests: the user row
    // is locked while the completion is checked and recorded.
    await sequelize.transaction(async (transaction) => {
      await User.findOne({
        where: {
          id: userId
        },
        transaction,
        lock: transaction.LOCK.UPDATE
      });

      const completedTask = await CompletedTask.findOne({
        where: {
          user_id: userId,
          task_id: taskId
        },
        transaction
      });

      if (completedTask) {
        throw taskError('conflict', 'Task already completed', 'already_completed');
      }

      await CompletedTask.create({
        user_id: userId,
        task_id: taskId
      }, { transaction });

      await Transactions.increase(userId, task.reward, 'task', { task_id: task.id }, true, transaction);
    });
  }

  // Asks Telegram whether the bot may write to the player, without writing
  // anything: a "typing" status is refused exactly when a message would be.
  async verifyBotMayWrite(user, task) {
    if (!user.telegram_id) {
      throw taskError('conflict', 'A Telegram account is required for this task', 'telegram_required');
    }

    try {
      await require("../../services/TelegramPayments").callBotApi('sendChatAction', {
        chat_id: Number(user.telegram_id),
        action: 'typing',
      });
    } catch (error) {
      const description = error.response?.description || error.description || error.message || String(error);

      if (CANNOT_WRITE_ERRORS.test(description)) {
        throw taskError('conflict', 'The bot may not write to the player', 'bot_not_allowed');
      }

      Audit.log('tasks.bot_messages_check_failed', null, { taskId: task.id, userId: user.id, error: description });
      throw taskError('serviceUnavailable', 'This cannot be verified right now', 'verification_unavailable');
    }

    // Allowed: reminders that failed before may go out again.
    await require("../../services/Notifier").unblock(user.telegram_id);
  }

  // Asks Telegram whether the player is in the task's channel. The bot has to
  // be an administrator of the channel to see its members.
  async verifyTelegramSubscription(user, task) {
    if (!user.telegram_id) {
      throw taskError('conflict', 'A Telegram account is required for this task', 'telegram_required');
    }

    const chatId = channelFromLink(task.link);

    if (!chatId) {
      Audit.log('tasks.subscription_check_unsupported_link', null, { taskId: task.id, link: task.link });
      throw taskError('serviceUnavailable', 'This subscription cannot be verified', 'verification_unavailable');
    }

    let member;

    try {
      member = await require("../../services/TelegramPayments").callBotApi('getChatMember', {
        chat_id: chatId,
        user_id: Number(user.telegram_id),
      });
    } catch (error) {
      const description = error.response?.description || error.description || error.message || String(error);

      if (NOT_A_MEMBER_ERRORS.test(description)) {
        throw taskError('conflict', 'Not subscribed to the channel', 'not_subscribed');
      }

      // Typically "member list is inaccessible": the bot is not an admin.
      Audit.log('tasks.subscription_check_failed', null, {
        taskId: task.id,
        chatId,
        userId: user.id,
        error: description,
      });
      throw taskError('serviceUnavailable', 'The subscription cannot be verified right now', 'verification_unavailable');
    }

    const isSubscribed = SUBSCRIBED_STATUSES.has(member?.status)
      || (member?.status === 'restricted' && member?.is_member === true);

    if (!isSubscribed) {
      throw taskError('conflict', 'Not subscribed to the channel', 'not_subscribed');
    }
  }
}

module.exports = new TaskController();
module.exports.channelFromLink = channelFromLink;
