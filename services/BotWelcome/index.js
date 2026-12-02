// The bot's answer to /start - the first message every user sends it: an
// 18+ and real-money warning with the terms and privacy policy, and a button
// that opens the mini app. Opening the app means accepting them.
const Config = require('../Config').data;
const Audit = require('../Audit');

// What the player gets first, then the 18+ terms in small print: opening the
// app still means accepting them.
const TEXTS = {
  ru: {
    body: [
      '🚀 <b>Добро пожаловать в {brand}!</b>',
      '',
      'Ракета взлетает — множитель растёт. Успейте забрать ставку, пока она не улетела.',
      '',
      '💎 Пополнение и вывод: USDT, TON, звёзды и подарки Telegram',
      '🎮 Демо-режим — попробуйте бесплатно, без пополнения',
      '',
      '<i>🔞 18+. Игра на реальные деньги: ставьте только то, что готовы потерять. Открывая приложение, вы подтверждаете, что вам есть 18 лет и азартные игры разрешены в вашей стране, и принимаете {terms} и {privacy}.</i>',
    ].join('\n'),
    bonus: '🎁 Бонус +{percent}% к первому пополнению, до {max} $',
    terms: 'Условия использования',
    privacy: 'Политику конфиденциальности',
    button: '🚀 Играть',
  },
  uk: {
    body: [
      '🚀 <b>Ласкаво просимо до {brand}!</b>',
      '',
      'Ракета злітає — множник зростає. Встигніть забрати ставку, поки вона не полетіла.',
      '',
      '💎 Поповнення та виведення: USDT, TON, зірки й подарунки Telegram',
      '🎮 Демо-режим — спробуйте безкоштовно, без поповнення',
      '',
      '<i>🔞 18+. Гра на реальні гроші: ставте лише те, що готові втратити. Відкриваючи застосунок, ви підтверджуєте, що вам виповнилося 18 років і азартні ігри дозволені у вашій країні, та приймаєте {terms} і {privacy}.</i>',
    ].join('\n'),
    bonus: '🎁 Бонус +{percent}% до першого поповнення, до {max} $',
    terms: 'Умови використання',
    privacy: 'Політику конфіденційності',
    button: '🚀 Грати',
  },
  uz: {
    body: [
      '🚀 <b>{brand}ga xush kelibsiz!</b>',
      '',
      'Raketa uchadi — koeffitsiyent oʻsadi. U uchib ketmasidan oldin yutugʻingizni olib qoling.',
      '',
      '💎 Hisobni toʻldirish va pul yechish: USDT, TON, Telegram yulduzlari va sovgʻalari',
      '🎮 Demo rejimi — pul kiritmasdan, bepul sinab koʻring',
      '',
      '<i>🔞 18+. Oʻyin haqiqiy pulga oʻynaladi: faqat yoʻqotishga tayyor boʻlgan pulingizni tiking. Ilovani ochish orqali siz 18 yoshga toʻlganingizni va mamlakatingizda qimor oʻyinlariga ruxsat berilganini tasdiqlaysiz hamda {terms} va {privacy}ni qabul qilasiz.</i>',
    ].join('\n'),
    bonus: '🎁 Birinchi toʻldirishga +{percent}% bonus, {max} $ gacha',
    terms: 'Foydalanish shartlari',
    privacy: 'Maxfiylik siyosati',
    button: '🚀 Oʻynash',
  },
  en: {
    body: [
      '🚀 <b>Welcome to {brand}!</b>',
      '',
      'The rocket takes off and the multiplier grows. Cash out before it flies away.',
      '',
      '💎 Deposit and withdraw: USDT, TON, Telegram Stars and gifts',
      '🎮 Demo mode — try it for free, no deposit needed',
      '',
      '<i>🔞 For adults 18+ only. Real-money games: only bet what you can afford to lose. By opening the app you confirm that you are 18 or older and that gambling is legal where you are, and you accept the {terms} and the {privacy}.</i>',
    ].join('\n'),
    bonus: '🎁 Bonus +{percent}% on your first deposit, up to {max} $',
    terms: 'Terms of Use',
    privacy: 'Privacy Policy',
    button: '🚀 Play',
  },
};

const escapeHtml = (value) => String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

function isStartCommand(message) {
  return message?.chat?.type === 'private' && /^\/start(?:@\w+)?(?:\s|$)/.test(String(message.text || ''));
}

// The public address of the mini app (https), without a trailing slash.
function appUrl() {
  return String(Config.publicAppUrl || '').replace(/\/+$/, '');
}

function buildWelcome(languageCode) {
  // Telegram's language of the player: ours if we have it, Russian for the
  // neighbours and when unknown, English for everybody else.
  const texts = TEXTS[require('../Notifier').languageFor(languageCode) || 'ru'] || TEXTS.ru;
  const base = appUrl();
  const link = (path, label) => (base ? `<a href="${base}${path}">${label}</a>` : label);

  // The first deposit bonus, while it is on: its own line after the ways
  // to deposit (the line that starts with the gem).
  const bonus = Config.firstDepositBonus || {};
  const bonusLine = bonus.enabled && bonus.percent > 0 && bonus.max > 0
    ? texts.bonus.replace('{percent}', String(bonus.percent)).replace('{max}', String(bonus.max))
    : null;
  const body = bonusLine
    ? texts.body.split('\n').flatMap((line) => (line.startsWith('💎') ? [line, bonusLine] : [line])).join('\n')
    : texts.body;

  const text = body
    .replace('{brand}', escapeHtml(Config.brandName || 'Podarix'))
    .replace('{terms}', link('/legal/terms.html', texts.terms))
    .replace('{privacy}', link('/legal/privacy.html', texts.privacy));

  return {
    text,
    parse_mode: 'HTML',
    link_preview_options: { is_disabled: true },
    // A web_app button needs an https address.
    ...(base.startsWith('https://')
      ? { reply_markup: { inline_keyboard: [[{ text: texts.button, web_app: { url: `${base}/` } }]] } }
      : {}),
  };
}

// callBotApi: (method, payload) => Promise - the bot's API client.
async function handleMessage(message, callBotApi) {
  if (!isStartCommand(message)) {
    return false;
  }

  try {
    await callBotApi('sendMessage', {
      chat_id: message.chat.id,
      ...buildWelcome(message.from?.language_code),
    });
  } catch (error) {
    Audit.log('bot.welcome.failed', null, {
      telegramId: message.from?.id || null,
      error: error.message || String(error),
    });
  }

  return true;
}

module.exports = {
  isStartCommand,
  buildWelcome,
  handleMessage,
};
