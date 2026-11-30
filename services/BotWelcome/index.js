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
      '💎 Пополнение: USDT, TON, звёзды и подарки Telegram',
      '⚡ Вывод в Crypto Bot, на TON-кошелёк, звёздами или подарком',
      '🎮 Демо-режим — попробуйте бесплатно, без пополнения',
      '',
      '<i>🔞 18+. Игра на реальные деньги: ставьте только то, что готовы потерять. Открывая приложение, вы подтверждаете, что вам есть 18 лет и азартные игры разрешены в вашей стране, и принимаете {terms} и {privacy}.</i>',
    ].join('\n'),
    terms: 'Условия использования',
    privacy: 'Политику конфиденциальности',
    button: '🚀 Играть',
  },
  en: {
    body: [
      '🚀 <b>Welcome to {brand}!</b>',
      '',
      'The rocket takes off and the multiplier grows. Cash out before it flies away.',
      '',
      '💎 Deposit with USDT, TON, Telegram Stars and gifts',
      '⚡ Withdraw to Crypto Bot, a TON wallet, in Stars or as a gift',
      '🎮 Demo mode — try it for free, no deposit needed',
      '',
      '<i>🔞 For adults 18+ only. Real-money games: only bet what you can afford to lose. By opening the app you confirm that you are 18 or older and that gambling is legal where you are, and you accept the {terms} and the {privacy}.</i>',
    ].join('\n'),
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
  const texts = String(languageCode || '').toLowerCase().startsWith('ru') || !languageCode ? TEXTS.ru : TEXTS.en;
  const base = appUrl();
  const link = (path, label) => (base ? `<a href="${base}${path}">${label}</a>` : label);

  const text = texts.body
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
