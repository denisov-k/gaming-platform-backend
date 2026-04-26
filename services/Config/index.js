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
      secret: ''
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
      secret: ''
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
      secret: 'test-api-secret'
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
