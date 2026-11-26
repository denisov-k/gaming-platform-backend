// The bot's answer to /start - the first message every user sends it: an
// 18+ and real-money warning with the terms and privacy policy, and a button
// that opens the mini app. Opening the app means accepting them.
const Config = require('../Config').data;
const Audit = require('../Audit');

const TEXTS = {
  ru: {
    body: [
      '🔞 <b>Только для лиц старше 18 лет.</b>',
      '',
      'Это игры на реальные деньги. Вы можете проиграть внесённые средства — играйте только на сумму, которую готовы потерять. Попробовать без риска можно в демо-режиме.',
      '',
      'Открывая приложение, вы подтверждаете, что вам исполнилось 18 лет и азартные игры разрешены в вашей стране, и принимаете {terms} и {privacy}.',
    ].join('\n'),
    terms: 'Условия использования',
    privacy: 'Политику конфиденциальности',
    button: 'Мне есть 18 — открыть игру',
  },
  en: {
    body: [
      '🔞 <b>For adults 18+ only.</b>',
      '',
      'These are real-money games. You can lose the funds you deposit — only play with money you can afford to lose. Demo mode lets you try without risk.',
      '',
      'By opening the app you confirm that you are 18 or older and that gambling is legal where you are, and you accept the {terms} and the {privacy}.',
    ].join('\n'),
    terms: 'Terms of Use',
    privacy: 'Privacy Policy',
    button: "I'm 18+ — open the game",
  },
};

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
