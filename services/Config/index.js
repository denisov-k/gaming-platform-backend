const fs = require('fs');
const path = require('path');

const ENV_CURRENT = process.env.NODE_ENV || 'development';
const ENV_PATH = path.resolve(process.cwd(), '.env');

const DEFAULTS_BY_ENV = {
  development: {
    storage: {
      host: '127.0.0.1',
      port: '5432',
      db: 'platform',
      user: '',
      password: '',
      autoSync: false,
      syncForce: false,
      runMigrations: false,
      runSeeds: false,
    },
    http: {
      port: 3000,
      corsOrigins: [
        'http://localhost:8080',
        'https://localhost:8080',
        'http://127.0.0.1:8080',
        'https://127.0.0.1:8080',
      ]
    },
    api: {
      secret: '',
      gameKey: ''
    },
    telegram: {
      secret: ''
    },
    cryptoBot: {
      token: '',
      apiBaseUrl: 'https://pay.crypt.bot/api',
    },
    pricing: {
      balanceUnitUsdRate: 1,
      starsPerBalanceUnit: 1,
      starsUsdRate: 0.015,
      coingeckoApiBaseUrl: 'https://api.coingecko.com/api/v3',
      coingeckoApiKey: '',
    },
    ton: {
      mnemonic: '',
      network: 'testnet',
      apiBaseUrl: 'https://testnet.toncenter.com/api/v3',
    }
  },
  production: {
    storage: {
      host: '5.35.125.173',
      port: '6432',
      db: 'platform-db',
      user: '',
      password: '',
      autoSync: false,
      syncForce: false,
      runMigrations: false,
      runSeeds: false,
    },
    http: {
      port: 3000,
      corsOrigins: [
        'https://x.testtty.ru',
        'https://testtty.ru',
        'https://poker.frontend-platform.dev.cookies.games',
        'https://poker.frontend-platform.stage.cookies.games',
      ]
    },
    api: {
      secret: '',
      gameKey: ''
    },
    telegram: {
      secret: ''
    },
    cryptoBot: {
      token: '',
      apiBaseUrl: 'https://pay.crypt.bot/api',
    },
    pricing: {
      balanceUnitUsdRate: 1,
      starsPerBalanceUnit: 1,
      starsUsdRate: 0.015,
      coingeckoApiBaseUrl: 'https://api.coingecko.com/api/v3',
      coingeckoApiKey: '',
    },
    ton: {
      mnemonic: '',
      network: 'mainnet',
      apiBaseUrl: 'https://toncenter.com/api/v3',
    }
  },
  test: {
    storage: {
      host: '127.0.0.1',
      port: '5432',
      db: 'platform_test',
      user: 'postgres',
      password: 'postgres',
      autoSync: false,
      syncForce: false,
      runMigrations: false,
      runSeeds: false,
    },
    http: {
      port: 0,
      corsOrigins: [
        'http://localhost:8080',
        'https://localhost:8080',
        'http://127.0.0.1:8080',
        'https://127.0.0.1:8080',
      ]
    },
    api: {
      secret: 'test-api-secret',
      gameKey: 'test-game-api-key'
    },
    telegram: {
      secret: 'test-telegram-secret'
    },
    cryptoBot: {
      token: 'test-crypto-bot-token',
      apiBaseUrl: 'https://pay.crypt.bot/api',
    },
    pricing: {
      balanceUnitUsdRate: 1,
      starsPerBalanceUnit: 1,
      starsUsdRate: 0.015,
      coingeckoApiBaseUrl: 'https://api.coingecko.com/api/v3',
      coingeckoApiKey: '',
    },
    ton: {
      mnemonic: 'test test test test test test test test test test test test test test test test test test test test test test test test',
      network: 'testnet',
      apiBaseUrl: 'https://testnet.toncenter.com/api/v3',
    }
  }
};

function loadDotEnv() {
  if (!fs.existsSync(ENV_PATH)) {
    return;
  }

  const content = fs.readFileSync(ENV_PATH, 'utf8');
  const lines = content.split(/\r?\n/);

  for (const line of lines) {
    const trimmed = line.trim();

    if (!trimmed || trimmed.startsWith('#')) {
      continue;
    }

    const separatorIndex = trimmed.indexOf('=');
    if (separatorIndex === -1) {
      continue;
    }

    const key = trimmed.slice(0, separatorIndex).trim();
    const rawValue = trimmed.slice(separatorIndex + 1).trim();
    const value = rawValue.replace(/^"(.*)"$/, '$1').replace(/^'(.*)'$/, '$1');

    if (!(key in process.env)) {
      process.env[key] = value;
    }
  }
}

loadDotEnv();

function getEnv(name, fallback) {
  return process.env[name] ?? fallback;
}

function getRequiredEnv(name, fallback) {
  const value = getEnv(name, fallback);

  if (typeof value === 'undefined' || value === null || value === '') {
    throw new Error(`Missing required environment variable: ${name}`);
  }

  return value;
}

function getListEnv(name, fallback = []) {
  const value = process.env[name];

  if (!value) {
    return fallback;
  }

  return value
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
}

function getBooleanEnv(name, fallback = false) {
  const value = process.env[name];

  if (typeof value === 'undefined') {
    return fallback;
  }

  return ['1', 'true', 'yes', 'on'].includes(String(value).toLowerCase());
}

let Index = {
  data: null,
  rev: 'n/a',
  init() {
    this.data = this._loadEnv(ENV_CURRENT);

    // API_SECRET signs tokens that reach players' browsers; a game server that
    // also held it could forge a token for any user.
    if (this.data.api.gameKey === this.data.api.secret) {
      throw new Error('GAME_API_KEY must differ from API_SECRET');
    }

    return this.data;
  },
  _loadEnv(env) {
    const config = DEFAULTS_BY_ENV[env] || DEFAULTS_BY_ENV.development;

    return {
      ...config,
      storage: {
        ...config.storage,
        host: getEnv('DB_HOST', config.storage.host),
        port: getEnv('DB_PORT', config.storage.port),
        db: getEnv('DB_NAME', config.storage.db),
        user: getRequiredEnv('DB_USER', config.storage.user),
        password: getRequiredEnv('DB_PASSWORD', config.storage.password),
        autoSync: getBooleanEnv('DB_AUTO_SYNC', config.storage.autoSync || false),
        syncForce: getBooleanEnv('DB_SYNC_FORCE', config.storage.syncForce || false),
        runMigrations: getBooleanEnv('DB_RUN_MIGRATIONS', config.storage.runMigrations || false),
        runSeeds: getBooleanEnv('DB_RUN_SEEDS', config.storage.runSeeds || false),
      },
      http: {
        ...config.http,
        port: getEnv('HTTP_PORT', config.http.port),
        corsOrigins: getListEnv('CORS_ALLOWED_ORIGINS', config.http.corsOrigins || []),
      },
      api: {
        ...config.api,
        secret: getRequiredEnv('API_SECRET', config.api.secret),
        // Shared with game servers only. Deliberately separate from API_SECRET,
        // which signs the game tokens that are handed to players' browsers.
        gameKey: getRequiredEnv('GAME_API_KEY', config.api.gameKey),
      },
      telegram: {
        ...config.telegram,
        secret: getRequiredEnv('TELEGRAM_BOT_TOKEN', config.telegram.secret),
      },
      cryptoBot: {
        ...config.cryptoBot,
        token: getEnv('CRYPTO_BOT_TOKEN', config.cryptoBot.token),
        apiBaseUrl: getEnv('CRYPTO_BOT_API_BASE_URL', config.cryptoBot.apiBaseUrl),
      },
      pricing: {
        ...config.pricing,
        balanceUnitUsdRate: Number(getEnv('BALANCE_UNIT_USD_RATE', config.pricing.balanceUnitUsdRate)),
        starsPerBalanceUnit: Number(getEnv('STARS_PER_BALANCE_UNIT', config.pricing.starsPerBalanceUnit)),
        starsUsdRate: Number(getEnv('STARS_USD_RATE', config.pricing.starsUsdRate)),
        coingeckoApiBaseUrl: getEnv('COINGECKO_API_BASE_URL', config.pricing.coingeckoApiBaseUrl),
        coingeckoApiKey: getEnv('COINGECKO_API_KEY', config.pricing.coingeckoApiKey),
        maxStaleSeconds: Number(getEnv('PRICING_MAX_STALE_SECONDS', 600)),
      },
      // Balance credited to every new account. 0 by default: a free amount
      // that can be withdrawn invites mass sign-ups.
      registrationBonus: Number(getEnv('REGISTRATION_BONUS', 0)),
      auth: {
        // Accounts by email and password, without Telegram. Closed in
        // production: anyone could create accounts in bulk there (invite
        // rewards, bonuses). Sign-in by password stays for existing accounts
        // such as the admin's.
        emailSignUp: getBooleanEnv('EMAIL_SIGN_UP', env !== 'production'),
        // Requests to /auth/sign_in, /auth/sign_up and /auth/telegram per
        // minute from one address. The test suite signs up from one address.
        ipLimitPerMinute: Number(getEnv('AUTH_IP_LIMIT_PER_MINUTE', env === 'test' ? 10000 : 20)),
        // Wrong passwords for one email before its password sign-in pauses
        // (from any address), and for how long.
        failedSignInLimit: Number(getEnv('AUTH_FAILED_SIGN_IN_LIMIT', 5)),
        failedSignInWindowMinutes: Number(getEnv('AUTH_FAILED_SIGN_IN_WINDOW_MINUTES', 15)),
      },
      // Public https address of the mini app; the bot links the documents and
      // its "open" button here.
      publicAppUrl: getEnv('PUBLIC_APP_URL', ''),
      games: {
        // Internal address of the crash game server (not the public one), for
        // its demo-mode report. Called with GAME_API_KEY.
        crashInternalUrl: getEnv('CRASH_INTERNAL_URL', ''),
      },
      giftPrices: {
        // GiftAsset API key (get one from @giftasset_api_tokens_bot). Without
        // it stock gifts can only be priced manually.
        apiKey: getEnv('GIFTASSET_API_KEY', ''),
        baseUrl: getEnv('GIFTASSET_API_BASE_URL', 'https://giftasset.gifts'),
        // Added on top of the market floor: marketplace fees and price moves.
        markupPercent: Number(getEnv('GIFT_PRICE_MARKUP_PERCENT', 10)),
      },
      giftMarket: {
        // A Telegram user account (not the bot) that receives deposited gifts
        // and buys gifts on Telegram's market for withdrawals. api_id and
        // api_hash from my.telegram.org; the session file is created by
        // `npm run gift_market_login` and gives full access to that account.
        apiId: Number(getEnv('TELEGRAM_API_ID', 0)) || 0,
        apiHash: getEnv('TELEGRAM_API_HASH', ''),
        sessionPath: getEnv('GIFT_MARKET_SESSION', ''),
        // What a Star costs the platform (buying Stars), and what it gets for
        // one (selling Stars through Fragment).
        starsBuyUsd: Number(getEnv('GIFT_MARKET_STARS_BUY_USD', getEnv('STARS_USD_RATE', config.pricing.starsUsdRate))),
        starsSellUsd: Number(getEnv('GIFT_MARKET_STARS_SELL_USD', 0.013)),
        // On top of the market price for a withdrawal; off it for a deposit.
        withdrawMarkupPercent: Number(getEnv('GIFT_MARKET_WITHDRAW_MARKUP_PERCENT', 10)),
        // The deposit discount covers Telegram's commission on reselling the
        // gift for TON (10%: the seller gets 90%); the withdrawal markup is
        // the same 10%.
        depositDiscountPercent: Number(getEnv('GIFT_MARKET_DEPOSIT_DISCOUNT_PERCENT', 10)),
        // A deposit by gift is bet this many times over before it can be
        // withdrawn (0: never). Keeps the platform from being an exchange
        // that turns gifts into cash above the market.
        depositWagerMultiplier: Number(getEnv('GIFT_MARKET_DEPOSIT_WAGER', 1)),
        // How far the price may rise between a withdrawal request and its
        // approval before the purchase is refused.
        priceTolerancePercent: Number(getEnv('GIFT_MARKET_PRICE_TOLERANCE_PERCENT', 5)),
        // A deposited gift is priced by its model. With fewer listings of the
        // model than this the price is easy to push up: such a gift waits
        // for a moderator instead of being credited.
        modelMinListings: Number(getEnv('GIFT_MARKET_MODEL_MIN_LISTINGS', 5)),
        // Every collection on the market is accepted and given out (an admin
        // can switch single ones off). false: only the ones an admin opens.
        allCollections: getBooleanEnv('GIFT_MARKET_ALL_COLLECTIONS', true),
        // A deposit worth more than this (balance units) is not credited
        // automatically: a moderator checks it.
        autoCreditMax: Number(getEnv('GIFT_MARKET_AUTO_CREDIT_MAX', 100)),
        // Pause between collections when prices are read in the background.
        sweepPauseMs: Number(getEnv('GIFT_MARKET_SWEEP_PAUSE_MS', 2000)),
      },
      withdrawals: {
        // Minimums are in balance units. Every payout costs the platform a
        // network or provider fee, so tiny requests are not accepted.
        minTon: Number(getEnv('WITHDRAW_MIN_TON', 1)),
        minCryptoBot: Number(getEnv('WITHDRAW_MIN_CRYPTOBOT', 1)),
        cryptoBotAsset: String(getEnv('WITHDRAW_CRYPTOBOT_ASSET', 'USDT')).toUpperCase(),
      },
      deposits: {
        walletTtlMinutes: Number(getEnv('DEPOSIT_WALLET_TTL_MINUTES', 30)),
        cryptoBotTtlMinutes: Number(getEnv('DEPOSIT_CRYPTOBOT_TTL_MINUTES', 60)),
        maxBalanceAmount: Number(getEnv('DEPOSIT_MAX_BALANCE_AMOUNT', 100000)),
      },
      ton: {
        ...config.ton,
        mnemonic: getRequiredEnv('TON_MNEMONIC', config.ton.mnemonic),
        network: getEnv('TON_NETWORK', config.ton.network),
        apiBaseUrl: getEnv('TON_API_BASE_URL', config.ton.apiBaseUrl),
      }
    };
  }
};

module.exports = Index;
