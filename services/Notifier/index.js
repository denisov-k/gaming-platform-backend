// Messages from the bot to players: tickets and results of the weekly draw,
// withdrawals, a rare reminder about money left on the balance, and the
// daily one about the box of the day.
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
// The box of the day (controllers/DailyBox): one message a day to those who
// opened a box on one of the last BOX_REMIND_DAYS days and have not opened
// today's. Whoever stops opening stops being reminded.
const BOX_REMIND_DAYS = 3;
const BOX_REMIND_BATCH = 500;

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
// Ukrainian counts like Russian: 1 квиток, 2 квитки, 5 квитків.
const ticketsUk = (n) => `${n} ${plural.ru(n, 'квиток', 'квитки', 'квитків')}`;
// Uzbek nouns do not change after a number: 5 ta chipta.
const ticketsUz = (n) => `${n} ta chipta`;

// "в воскресенье в 20:00 по Москве" / "on Sunday at 17:00 UTC".
function formatDraw(date, language) {
  if (!date) return '';
  const at = new Date(date);
  if (language === 'ru') {
    const day = at.toLocaleDateString('ru-RU', { weekday: 'long', timeZone: 'Europe/Moscow' });
    const time = at.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Moscow' });
    return `${day === 'вторник' ? 'во' : 'в'} ${day.replace(/а$/, 'у')} в ${time} по Москве`;
  }
  if (language === 'uk') {
    // "у неділю о 19:00 за Києвом"
    const day = at.toLocaleDateString('uk-UA', { weekday: 'long', timeZone: 'Europe/Kyiv' });
    const time = at.toLocaleTimeString('uk-UA', { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Kyiv' });
    return `у ${day.replace(/я$/, 'ю').replace(/а$/, 'у')} ${time.startsWith('11') ? 'об' : 'о'} ${time} за Києвом`;
  }
  if (language === 'uz') {
    // "yakshanba kuni soat 22:00 da (Toshkent vaqti bilan)"
    const day = at.toLocaleDateString('uz-Latn-UZ', { weekday: 'long', timeZone: 'Asia/Tashkent' });
    const time = at.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Tashkent' });
    return `${day} kuni soat ${time} da (Toshkent vaqti bilan)`;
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
    uk: (p) => `🎟 Ваш друг зробив ставку — ${p.added > 1 ? `у вас +${ticketsUk(p.added)}` : 'у вас новий квиток'} на розіграш <b>${escapeHtml(p.prize)}</b>.\nУсього у вас ${ticketsUk(p.tickets)}. Розіграш ${formatDraw(p.drawAt, 'uk')}.`,
    uz: (p) => `🎟 Doʻstingiz tikish qildi — ${p.added > 1 ? `sizga +${ticketsUz(p.added)} qoʻshildi` : 'sizga yangi chipta qoʻshildi'}. Sovrin: <b>${escapeHtml(p.prize)}</b>.\nJami chiptalaringiz: ${p.tickets} ta. Sovrinli oʻyin ${formatDraw(p.drawAt, 'uz')} boʻlib oʻtadi.`,
    en: (p) => `🎟 Your friend placed a bet — ${p.added > 1 ? `+${ticketsEn(p.added)}` : 'a new ticket'} for the <b>${escapeHtml(p.prize)}</b> draw.\nYou have ${ticketsEn(p.tickets)}. The draw is ${formatDraw(p.drawAt, 'en')}.`,
  },
  raffle_reminder: {
    ru: (p) => `⏰ Через 2 часа разыгрываем <b>${escapeHtml(p.prize)}</b>. У вас ${ticketsRu(p.tickets)}.\nЕщё успеете пригласить друзей и добавить билетов.`,
    uk: (p) => `⏰ За 2 години розігруємо <b>${escapeHtml(p.prize)}</b>. У вас ${ticketsUk(p.tickets)}.\nЩе встигнете запросити друзів і додати квитків.`,
    uz: (p) => `⏰ 2 soatdan keyin <b>${escapeHtml(p.prize)}</b> oʻynaladi. Sizda ${ticketsUz(p.tickets)} bor.\nDoʻstlarni taklif qilib, yana chipta olishga ulgurasiz.`,
    en: (p) => `⏰ <b>${escapeHtml(p.prize)}</b> is drawn in 2 hours. You have ${ticketsEn(p.tickets)}.\nThere is still time to invite friends for more tickets.`,
  },
  raffle_won: {
    ru: (p) => `🏆 <b>Поздравляем! Вы выиграли ${escapeHtml(p.prize)}!</b>\n${p.tickets === 1 ? 'Ваш билет' : `Ваши ${ticketsRu(p.tickets)}`} из ${p.total} ${p.tickets === 1 ? 'сыграл' : 'сыграли'}. Подарок придёт в Telegram после проверки.`,
    uk: (p) => `🏆 <b>Вітаємо! Ви виграли ${escapeHtml(p.prize)}!</b>\n${p.tickets === 1 ? 'Ваш квиток' : `Ваші ${ticketsUk(p.tickets)}`} із ${p.total} ${p.tickets === 1 ? 'зіграв' : 'зіграли'}. Подарунок надійде в Telegram після перевірки.`,
    uz: (p) => `🏆 <b>Tabriklaymiz! Siz ${escapeHtml(p.prize)} yutib oldingiz!</b>\nJami ${p.total} ta chiptadan sizning ${p.tickets === 1 ? 'chiptangiz' : `${p.tickets} ta chiptangiz`} yutdi. Sovgʻa tekshiruvdan soʻng Telegram orqali yuboriladi.`,
    en: (p) => `🏆 <b>Congratulations! You won ${escapeHtml(p.prize)}!</b>\nYour ${ticketsEn(p.tickets)} out of ${p.total} did it. The gift arrives in Telegram after a check.`,
  },
  raffle_lost: {
    ru: (p) => `Розыгрыш завершён: <b>${escapeHtml(p.prize)}</b> выиграл ${escapeHtml(p.winner)}.\nНовый розыгрыш уже идёт — приглашайте друзей, билеты считаются заново.`,
    uk: (p) => `Розіграш завершено: переможець — ${escapeHtml(p.winner)}, приз — <b>${escapeHtml(p.prize)}</b>.\nНовий розіграш уже триває — запрошуйте друзів, квитки рахуються заново.`,
    uz: (p) => `Sovrinli oʻyin yakunlandi: <b>${escapeHtml(p.prize)}</b> sovrinini ${escapeHtml(p.winner)} yutib oldi.\nYangi sovrinli oʻyin boshlandi — doʻstlarni taklif qiling, chiptalar noldan hisoblanadi.`,
    en: (p) => `The draw is over: ${escapeHtml(p.winner)} won <b>${escapeHtml(p.prize)}</b>.\nA new draw has started — invite friends, tickets count from zero.`,
  },
  raffle_rolled_over: {
    ru: (p) => `Билетов на розыгрыш не хватило, поэтому <b>${escapeHtml(p.prize)}</b> переходит на следующую неделю.\n${p.tickets === 1 ? 'Ваш билет остаётся' : `Ваши ${ticketsRu(p.tickets)} остаются`} в игре.`,
    uk: (p) => `Квитків на розіграш не вистачило, тому <b>${escapeHtml(p.prize)}</b> переходить на наступний тиждень.\n${p.tickets === 1 ? 'Ваш квиток залишається' : `Ваші ${ticketsUk(p.tickets)} залишаються`} у грі.`,
    uz: (p) => `Chiptalar yetarli boʻlmadi, shuning uchun <b>${escapeHtml(p.prize)}</b> keyingi haftaga oʻtkazildi.\nChiptalaringiz (${p.tickets} ta) sovrinli oʻyinda qoladi.`,
    en: (p) => `There were not enough tickets, so <b>${escapeHtml(p.prize)}</b> moves to next week.\nYour ${ticketsEn(p.tickets)} stay in the draw.`,
  },
  withdraw_done: {
    ru: (p) => (p.stars
      ? `✅ Вывод выполнен: <b>${p.stars} ⭐</b> отправлены на ваш аккаунт Telegram.`
      : `✅ Вывод ${p.gift ? `подарка <b>${escapeHtml(p.gift)}</b>` : `<b>${money(p.amount)} $</b>`} выполнен.`),
    uk: (p) => (p.stars
      ? `✅ Виведення виконано: <b>${p.stars} ⭐</b> надіслано на ваш акаунт Telegram.`
      : `✅ Виведення ${p.gift ? `подарунка <b>${escapeHtml(p.gift)}</b>` : `<b>${money(p.amount)} $</b>`} виконано.`),
    uz: (p) => (p.stars
      ? `✅ Pul yechildi: <b>${p.stars} ⭐</b> Telegram akkauntingizga yuborildi.`
      : (p.gift ? `✅ <b>${escapeHtml(p.gift)}</b> sovgʻasi sizga yuborildi.` : `✅ <b>${money(p.amount)} $</b> yechib berildi.`)),
    en: (p) => (p.stars
      ? `✅ Your withdrawal is done: <b>${p.stars} ⭐</b> were sent to your Telegram account.`
      : `✅ Your withdrawal of ${p.gift ? `<b>${escapeHtml(p.gift)}</b>` : `<b>${money(p.amount)} $</b>`} is done.`),
  },
  withdraw_rejected: {
    ru: (p) => (p.prize
      ? `Приз <b>${escapeHtml(p.gift)}</b> не выдан: проверка не пройдена. Если это ошибка, напишите в поддержку.`
      : `Заявка на вывод ${money(p.amount)} $ отклонена, деньги вернулись на баланс.`),
    uk: (p) => (p.prize
      ? `Приз <b>${escapeHtml(p.gift)}</b> не видано: перевірку не пройдено. Якщо це помилка, напишіть у підтримку.`
      : `Заявку на виведення ${money(p.amount)} $ відхилено, гроші повернулися на баланс.`),
    uz: (p) => (p.prize
      ? `<b>${escapeHtml(p.gift)}</b> sovrini berilmadi: tekshiruvdan oʻtmadi. Agar bu xato boʻlsa, qoʻllab-quvvatlash xizmatiga yozing.`
      : `${money(p.amount)} $ yechish soʻrovi rad etildi, pul balansingizga qaytarildi.`),
    en: (p) => (p.prize
      ? `The prize <b>${escapeHtml(p.gift)}</b> was not given out: it did not pass the check. If this is a mistake, contact support.`
      : `Your withdrawal of ${money(p.amount)} $ was declined; the money is back on your balance.`),
  },
  deposit_chain: {
    ru: (p) => `✅ Пополнение зачислено: <b>${money(p.amount)} $</b> (${p.usdt} USDT). Удачной игры!`,
    uk: (p) => `✅ Поповнення зараховано: <b>${money(p.amount)} $</b> (${p.usdt} USDT). Вдалої гри!`,
    uz: (p) => `✅ Hisobingiz toʻldirildi: <b>${money(p.amount)} $</b> (${p.usdt} USDT). Omad!`,
    en: (p) => `✅ Deposit credited: <b>${money(p.amount)} $</b> (${p.usdt} USDT). Good luck!`,
  },
  daily_box_reminder: {
    ru: () => `🎁 Коробка дня ждёт: внутри приз на игру, до <b>5 $</b>. Сегодняшняя сгорит в полночь по Москве.`,
    uk: () => `🎁 Коробка дня чекає: усередині приз на гру, до <b>5 $</b>. Сьогоднішня згорить опівночі за Москвою.`,
    uz: () => `🎁 Kun qutisi kutmoqda: ichida oʻyin uchun sovgʻa, <b>5 $</b> gacha. Bugungisi Moskva vaqti bilan yarim tunda yoʻqoladi.`,
    en: () => `🎁 The box of the day is waiting: a prize to play with inside, up to <b>5 $</b>. Today's is gone at midnight Moscow time.`,
  },
  balance_reminder: {
    ru: (p) => `🚀 На вашем балансе <b>${money(p.balance)} $</b>. Ракета уже на старте — заходите сыграть.`,
    uk: (p) => `🚀 На вашому балансі <b>${money(p.balance)} $</b>. Ракета вже на старті — заходьте зіграти.`,
    uz: (p) => `🚀 Balansingizda <b>${money(p.balance)} $</b> bor. Raketa uchishga tayyor — kirib oʻynang.`,
    en: (p) => `🚀 You have <b>${money(p.balance)} $</b> on your balance. The rocket is ready — come and play.`,
  },
};

const BUTTONS = {
  ru: { open: 'Открыть', promo: 'Пригласить друзей', wallet: 'Кошелёк', play: 'Играть', box: 'Открыть коробку' },
  uk: { open: 'Відкрити', promo: 'Запросити друзів', wallet: 'Гаманець', play: 'Грати', box: 'Відкрити коробку' },
  uz: { open: 'Ochish', promo: 'Doʻstlarni taklif qilish', wallet: 'Hamyon', play: 'Oʻynash', box: 'Qutini ochish' },
  en: { open: 'Open', promo: 'Invite friends', wallet: 'Wallet', play: 'Play', box: 'Open the box' },
};

// The languages the apps and the bot speak (the same set as the apps' i18n
// resources and the /auth/language route).
const LANGUAGES = ['ru', 'en', 'uk', 'uz'];
const languageOf = (user) => (LANGUAGES.includes(user?.language) ? user.language : 'ru');

// Languages whose speakers usually read Russian better than English (the
// same list as the apps' i18n).
const RUSSIAN_READERS = new Set(['uk', 'be', 'kk', 'uz', 'ky', 'tg', 'tk', 'az', 'hy', 'ka']);

// Our language for a Telegram language code: its own if we have it, "ru"
// for the neighbours, "en" for everybody else; null if unknown.
function languageFor(code) {
  const base = typeof code === 'string' && code ? code.toLowerCase().split('-')[0] : null;
  if (!base) return null;
  if (LANGUAGES.includes(base)) return base;
  return RUSSIAN_READERS.has(base) ? 'ru' : 'en';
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
    const failed = (error) => Audit.log('notifier.reminders_failed', null, { error: error.message || String(error) });
    const run = () => {
      this.remindIdle().catch(failed);
      this.remindDailyBox().catch(failed);
    };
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

// ---- the box of the day ----------------------------------------------------

// From the configured hour (dailyBox.remindHourUtc: the afternoon in Moscow)
// to the end of the day, to everybody who opened a box lately and not
// today's. One message a day each: users.box_reminded_on is set first, in a
// statement that only one server wins.
NotifierService.prototype.remindDailyBox = async function remindDailyBox(now = new Date()) {
  const config = Config.dailyBox || {};
  if (!config.enabled || !(Number(config.remindHourUtc) >= 0)) return 0;

  const DailyBox = require('../../controllers/DailyBox');
  const today = DailyBox.dayOf(now);
  // Not before the hour, by the clock of the day's time zone.
  const offset = Number(config.utcOffsetHours) || 0;
  const localHour = new Date(now.getTime() + offset * 3600_000).getUTCHours();
  const remindLocalHour = (((Number(config.remindHourUtc) + offset) % 24) + 24) % 24;
  if (localHour < remindLocalHour) return 0;

  const since = DailyBox.dayOf(new Date(now.getTime() - BOX_REMIND_DAYS * 86_400_000));
  const [rows] = await sequelize.query(
    `UPDATE "users" u SET "box_reminded_on" = :today
      WHERE u."id" IN (
        SELECT c."id" FROM "users" c
         WHERE c."telegram_id" IS NOT NULL
           AND c."bot_blocked_at" IS NULL
           AND c."box_reminded_on" IS DISTINCT FROM CAST(:today AS DATE)
           AND EXISTS (SELECT 1 FROM "daily_boxes" b WHERE b."user_id" = c."id" AND b."day" >= :since AND b."day" < :today)
           AND NOT EXISTS (SELECT 1 FROM "daily_boxes" b WHERE b."user_id" = c."id" AND b."day" = :today)
         ORDER BY c."id"
         LIMIT :limit
      )
        AND u."box_reminded_on" IS DISTINCT FROM CAST(:today AS DATE)
      RETURNING u."id";`,
    { replacements: { today, since, limit: BOX_REMIND_BATCH } }
  );

  for (const row of rows) {
    await this.send(row.id, 'daily_box_reminder', {}, { button: 'box', path: '/promo?tab=box' });
  }

  return rows.length;
};

module.exports = new NotifierService();
module.exports.MESSAGES = MESSAGES;
module.exports.languageFor = languageFor;
module.exports.LANGUAGES = LANGUAGES;
