const fs = require('fs');
const path = require('path');

const ENV_CURRENT = process.env.NODE_ENV || 'development';
const BASE_PATH = './configs/{env}.json';
const ENV_PATH = path.resolve(process.cwd(), '.env');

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
    const file = fs.readFileSync(BASE_PATH.replace('{env}', env), 'utf8');
    const config = JSON.parse(file);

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
      ton: {
        ...config.ton,
        mnemonic: getRequiredEnv('TON_MNEMONIC', config.ton.mnemonic),
      }
    };
  }
};

module.exports = Index;
