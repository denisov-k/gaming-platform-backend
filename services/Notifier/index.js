// Messages from the bot to players: tickets and results of the weekly draw,
// withdrawals, and a rare reminder about money left on the balance.
//
// A bot can write only to people who started it. When Telegram refuses
// (never started, blocked) the player is marked (users.bot_blocked_at) and
// skipped until they write to the bot again. Messages go out through a
// queue, well under Telegram's limit of 30 a second.
const Config = require('../Config').data;
const Storage = require('../Storage');
const Audit = require('../Audit');

const User = Storage.db.user;
const sequelize = Storage.db.sequelize;

// One message every 60 ms: about 16 a second.
const SEND_GAP_MS = 60;
// The balance reminder: after this many days without a bet, once per quiet
// spell, only for a balance worth coming back to, and only in the daytime
// (UTC hours: Moscow afternoon and evening).
const REMIND_AFTER_DAYS = 3;
const REMIND_UNTIL_DAYS = 30;
const REMIND_MIN_BALANCE = 1;
const REMIND_HOURS_UTC = [9, 17];
const REMIND_CHECK_MS = 60 * 60_000;
const REMIND_BATCH = 200;

const escapeHtml = (value) => String(value ?? '')
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const money = (value) => Number(value || 0).toFixed(2).replace(/\.00$/, '');

const plural = {
  // 1 билет, 2 билета, 5 билетов
  ru: (n, one, few, many) => {
    const mod10 = n % 10;
    const mod100 = n % 100;
    if (mod10 === 1 && mod100 !== 11) return one;
    if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return few;
    return many;
  },
};
const ticketsRu = (n) => `${n} ${plural.ru(n, 'билет', 'билета', 'билетов')}`;

// "в воскресенье в 20:00 по Москве" / "on Sunday at 17:00 UTC".
function formatDraw(date, language) {
  if (!date) return '';
  const at = new Date(date);
  if (language === 'ru') {
    const day = at.toLocaleDateString('ru-RU', { weekday: 'long', timeZone: 'Europe/Moscow' });
    const time = at.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Moscow' });
    return `${day === 'вторник' ? 'во' : 'в'} ${day.replace(/а$/, 'у')} в ${time} по Москве`;
  }
  const day = at.toLocaleDateString('en-GB', { weekday: 'long', timeZone: 'UTC' });
  const time = at.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', timeZone: 'UTC' });
  return `on ${day} at ${time} UTC`;
}
const ticketsEn = (n) => `${n} ticket${n === 1 ? '' : 's'}`;

// key -> language -> (params) => text (HTML). `button` is the label of the
// button that opens the app at `path`.
const MESSAGES = {
  raffle_ticket: {
    ru: (p) => `🎟 Ваш друг сделал ставку — ${p.added > 1 ? `у вас +${ticketsRu(p.added)}` : 'у вас новый билет'} на розыгрыш <b>${escapeHtml(p.prize)}</b>.\nВсего у вас ${ticketsRu(p.tickets)}. Розыгрыш ${formatDraw(p.drawAt, 'ru')}.`,
    en: (p) => `🎟 Your friend placed a bet — ${p.added > 1 ? `+${ticketsEn(p.added)}` : 'a new ticket'} for the <b>${escapeHtml(p.prize)}</b> draw.\nYou have ${ticketsEn(p.tickets)}. The draw is ${formatDraw(p.drawAt, 'en')}.`,
  },
  raffle_reminder: {
    ru: (p) => `⏰ Через 2 часа разыгрываем <b>${escapeHtml(p.prize)}</b>. У вас ${ticketsRu(p.tickets)}.\nЕщё успеете пригласить друзей и добавить билетов.`,
    en: (p) => `⏰ <b>${escapeHtml(p.prize)}</b> is drawn in 2 hours. You have ${ticketsEn(p.tickets)}.\nThere is still time to invite friends for more tickets.`,
  },
  raffle_won: {
    ru: (p) => `🏆 <b>Поздравляем! Вы выиграли ${escapeHtml(p.prize)}!</b>\n${p.tickets === 1 ? 'Ваш билет' : `Ваши ${ticketsRu(p.tickets)}`} из ${p.total} ${p.tickets === 1 ? 'сыграл' : 'сыграли'}. Подарок придёт в Telegram после проверки.`,
    en: (p) => `🏆 <b>Congratulations! You won ${escapeHtml(p.prize)}!</b>\nYour ${ticketsEn(p.tickets)} out of ${p.total} did it. The gift arrives in Telegram after a check.`,
  },
  raffle_lost: {
    ru: (p) => `Розыгрыш завершён: <b>${escapeHtml(p.prize)}</b> выиграл ${escapeHtml(p.winner)}.\nНовый розыгрыш уже идёт — приглашайте друзей, билеты считаются заново.`,
    en: (p) => `The draw is over: ${escapeHtml(p.winner)} won <b>${escapeHtml(p.prize)}</b>.\nA new draw has started — invite friends, tickets count from zero.`,
  },
  raffle_rolled_over: {
    ru: (p) => `Билетов на розыгрыш не хватило, поэтому <b>${escapeHtml(p.prize)}</b> переходит на следующую неделю.\n${p.tickets === 1 ? 'Ваш билет остаётся' : `Ваши ${ticketsRu(p.tickets)} остаются`} в игре.`,
    en: (p) => `There were not enough tickets, so <b>${escapeHtml(p.prize)}</b> moves to next week.\nYour ${ticketsEn(p.tickets)} stay in the draw.`,
  },
  withdraw_done: {
    ru: (p) => (p.stars
      ? `✅ Вывод выполнен: <b>${p.stars} ⭐</b> отправлены на ваш аккаунт Telegram.`
      : `✅ Вывод ${p.gift ? `подарка <b>${escapeHtml(p.gift)}</b>` : `<b>${money(p.amount)} $</b>`} выполнен.`),
    en: (p) => (p.stars
      ? `✅ Your withdrawal is done: <b>${p.stars} ⭐</b> were sent to your Telegram account.`
      : `✅ Your withdrawal of ${p.gift ? `<b>${escapeHtml(p.gift)}</b>` : `<b>${money(p.amount)} $</b>`} is done.`),
  },
  withdraw_rejected: {
    ru: (p) => (p.prize
      ? `Приз <b>${escapeHtml(p.gift)}</b> не выдан: проверка не пройдена. Если это ошибка, напишите в поддержку.`
      : `Заявка на вывод ${money(p.amount)} $ отклонена, деньги вернулись на баланс.`),
    en: (p) => (p.prize
      ? `The prize <b>${escapeHtml(p.gift)}</b> was not given out: it did not pass the check. If this is a mistake, contact support.`
      : `Your withdrawal of ${money(p.amount)} $ was declined; the money is back on your balance.`),
  },
  deposit_chain: {
    ru: (p) => `✅ Пополнение зачислено: <b>${money(p.amount)} $</b> (${p.usdt} USDT). Удачной игры!`,
    en: (p) => `✅ Deposit credited: <b>${money(p.amount)} $</b> (${p.usdt} USDT). Good luck!`,
  },
  balance_reminder: {
    ru: (p) => `🚀 На вашем балансе <b>${money(p.balance)} $</b>. Ракета уже на старте — заходите сыграть.`,
    en: (p) => `🚀 You have <b>${money(p.balance)} $</b> on your balance. The rocket is ready — come and play.`,
  },
};

const BUTTONS = {
  ru: { open: 'Открыть', promo: 'Пригласить друзей', wallet: 'Кошелёк', play: 'Играть' },
  en: { open: 'Open', promo: 'Invite friends', wallet: 'Wallet', play: 'Play' },
};

const languageOf = (user) => (user?.language === 'en' ? 'en' : 'ru');

// Languages whose speakers usually read Russian better than English (the
// same list as the apps' i18n).
const RUSSIAN_READERS = new Set(['uk', 'be', 'kk', 'uz', 'ky', 'tg', 'tk', 'az', 'hy', 'ka']);

// Our language for a Telegram language code: "ru" for Russian and the
// neighbours, "en" for everybody else; null if unknown.
function languageFor(code) {
  const base = typeof code === 'string' && code ? code.toLowerCase().split('-')[0] : null;
  if (!base) return null;
  return base === 'ru' || RUSSIAN_READERS.has(base) ? 'ru' : 'en';
}

function appUrl() {
  return String(Config.publicAppUrl || '').replace(/\/+$/, '');
}

class NotifierService {
  constructor() {
    this.queue = [];
    this.sending = null;
    // Off in tests unless a test switches it on.
    this.enabled = process.env.NODE_ENV !== 'test';
    this.reminderTimer = null;
  }

  // Queues a message to a user (a model instance or an id). `button`: which
  // label, `path`: where in the app it opens.
  async send(userOrId, key, params = {}, { button = 'open', path = '/' } = {}) {
    if (!this.enabled) return false;

    const user = typeof userOrId === 'object' && userOrId ? userOrId : await User.findByPk(userOrId);
    if (!user?.telegram_id || user.bot_blocked_at) return false;

    const language = languageOf(user);
    const text = MESSAGES[key]?.[language]?.(params);
    if (!text) return false;

    const base = appUrl();
    this.queue.push({
      userId: user.id,
      key,
      payload: {
        chat_id: Number(user.telegram_id),
        text,
        parse_mode: 'HTML',
        link_preview_options: { is_disabled: true },
        // A web_app button needs an https address.
        ...(base.startsWith('https://')
          ? { reply_markup: { inline_keyboard: [[{ text: BUTTONS[language][button] || BUTTONS[language].open, web_app: { url: `${base}${path}${path.includes('?') ? '&' : '?'}from=bot_${key}` } }]] } }
          : {}),
      },
    });
    this.drain();
    return true;
  }

  // Sends what is queued, one by one. Resolves when the queue is empty.
  drain() {
    if (!this.sending) {
      this.sending = (async () => {
        while (this.queue.length) {
          const item = this.queue.shift();
          await this.deliver(item);
          if (this.queue.length) await new Promise((resolve) => setTimeout(resolve, SEND_GAP_MS));
        }
      })().finally(() => {
        this.sending = null;
      });
    }
    return this.sending;
  }

  async deliver(item, attempt = 1) {
    try {
      await require('../TelegramPayments').callBotApi('sendMessage', item.payload);
      require('../Analytics').track(item.userId, 'bot_message', { key: item.key, delivered: true }, 'bot');
    } catch (error) {
      const code = error.response?.error_code ?? error.code;
      const retryAfter = Number(error.response?.parameters?.retry_after);

      if (code === 429 && retryAfter > 0 && attempt < 3) {
        await new Promise((resolve) => setTimeout(resolve, retryAfter * 1000));
        return this.deliver(item, attempt + 1);
      }

      if (code === 403 || /bot was blocked|chat not found|user is deactivated|can't initiate/i.test(error.message || '')) {
        // Not started or blocked: skip this player until they come back.
        require('../Analytics').track(item.userId, 'bot_message', { key: item.key, delivered: false }, 'bot');
        await User.update({ bot_blocked_at: new Date() }, { where: { id: item.userId } }).catch(() => undefined);
        return;
      }

      Audit.log('notifier.send_failed', null, { userId: item.userId, key: item.key, error: error.message || String(error) });
    }
  }

  // The player wrote to the bot (e.g. /start): it may write to them again.
  async unblock(telegramId) {
    if (!telegramId) return;
    await User.update({ bot_blocked_at: null }, { where: { telegram_id: telegramId } }).catch(() => undefined);
  }

  // ---- balance reminder ----------------------------------------------------

  start() {
    if (!this.enabled || this.reminderTimer) return;
    const run = () => this.remindIdle().catch((error) => {
      Audit.log('notifier.reminders_failed', null, { error: error.message || String(error) });
    });
    this.reminderTimer = setInterval(run, REMIND_CHECK_MS);
    this.reminderTimer.unref?.();
  }

  // Players with money on the balance and no bet for REMIND_AFTER_DAYS, not
  // reminded since their last bet: one message each.
  async remindIdle(now = new Date()) {
    const hour = now.getUTCHours();
    if (hour < REMIND_HOURS_UTC[0] || hour >= REMIND_HOURS_UTC[1]) return 0;

    const [rows] = await sequelize.query(
      `SELECT u."id", u."balance"
         FROM "users" u
         JOIN LATERAL (
           SELECT MAX(t."createdAt") AS "last_bet" FROM "transactions" t
            WHERE t."user_id" = u."id" AND t."reason" = 'purchase'
         ) b ON TRUE
        WHERE u."telegram_id" IS NOT NULL
          AND u."bot_blocked_at" IS NULL
          AND u."balance" >= :minBalance
          AND b."last_bet" IS NOT NULL
          AND b."last_bet" < :quietSince
          AND b."last_bet" > :giveUpBefore
          AND (u."reminded_at" IS NULL OR u."reminded_at" < b."last_bet")
        ORDER BY u."id"
        LIMIT :limit;`,
      {
        replacements: {
          minBalance: REMIND_MIN_BALANCE,
          quietSince: new Date(now.getTime() - REMIND_AFTER_DAYS * 86_400_000),
          giveUpBefore: new Date(now.getTime() - REMIND_UNTIL_DAYS * 86_400_000),
          limit: REMIND_BATCH,
        },
      }
    );

    for (const row of rows) {
      await User.update({ reminded_at: now }, { where: { id: row.id } });
      await this.send(row.id, 'balance_reminder', { balance: row.balance }, { button: 'play', path: '/' });
    }

    return rows.length;
  }
}

module.exports = new NotifierService();
module.exports.MESSAGES = MESSAGES;
module.exports.languageFor = languageFor;
