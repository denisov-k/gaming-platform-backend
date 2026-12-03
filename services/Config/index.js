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
        'https://podarix.tech',
        'https://www.podarix.tech',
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
        // What a paid invoice is converted into on the app's balance
        // (Crypto Pay swap_to; not guaranteed, at a spread of about 2%).
        // Off by default: USDT stays USDT and pays USDT withdrawals; only
        // what the treasury needs is changed into TON, by hand. "TON" (shown
        // as Gram) converts every payment.
        swapTo: String(getEnv('CRYPTOBOT_SWAP_TO', '')).trim().toUpperCase(),
        // Crypto Pay keeps this share of every paid invoice (3%). The player
        // pays it on top: the invoice is the balance amount / (1 - fee), so
        // what reaches the app covers the amount credited. 0: the platform
        // bears it.
        payerFeePercent: Math.min(Math.max(Number(getEnv('CRYPTOBOT_PAYER_FEE_PERCENT', 3)), 0), 50),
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
      // The product's name, as the bot greets players.
      brandName: getEnv('BRAND_NAME', 'Podarix'),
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
      // A bonus on a player's first deposit (controllers/Transactions): a share
      // of the deposit on top, up to `max`. The bonus has to be bet
      // `wagerMultiplier` times before it can leave (users.wager_remaining).
      // Deposits by gift bring none: they have a wagering rule of their own.
      // Off in tests unless a test turns it on.
      firstDepositBonus: {
        enabled: getBooleanEnv('FIRST_DEPOSIT_BONUS_ENABLED', ENV_CURRENT !== 'test'),
        percent: Math.max(Number(getEnv('FIRST_DEPOSIT_BONUS_PERCENT', 100)) || 0, 0),
        max: Math.max(Number(getEnv('FIRST_DEPOSIT_BONUS_MAX', 10)) || 0, 0),
        wagerMultiplier: Math.max(Number(getEnv('FIRST_DEPOSIT_BONUS_WAGER', 5)) || 0, 0),
      },
      // The box of the day (controllers/DailyBox): a small prize once a day,
      // in the promo section. A money prize has to be bet `wagerMultiplier`
      // times before anything can be withdrawn. `requireBotAccess`: only for
      // players the bot may write to. The day changes at midnight of the
      // time zone `utcOffsetHours` (Moscow). Off in tests unless a test
      // turns it on.
      // Inviting friends (services/ReferralRewards): the inviter earns
      // `turnoverPercent` of every real bet the friends place, for as long as
      // they play. 1% is a third of what the game keeps (3%). Off in tests
      // unless a test turns it on.
      referral: {
        enabled: getBooleanEnv('REFERRAL_ENABLED', ENV_CURRENT !== 'test'),
        turnoverPercent: Math.min(Math.max(Number(getEnv('REFERRAL_TURNOVER_PERCENT', 1)) || 0, 0), 3),
      },
      dailyBox: {
        enabled: getBooleanEnv('DAILY_BOX_ENABLED', ENV_CURRENT !== 'test'),
        requireBotAccess: getBooleanEnv('DAILY_BOX_REQUIRE_BOT', true),
        wagerMultiplier: Math.max(Number(getEnv('DAILY_BOX_WAGER', 10)) || 0, 0),
        utcOffsetHours: Number(getEnv('DAILY_BOX_UTC_OFFSET', 3)) || 0,
        // From this hour (UTC; 12 is 15:00 in Moscow) the bot reminds those
        // who opened a box lately and not today's (services/Notifier). A
        // negative value: no reminders.
        remindHourUtc: Number(getEnv('DAILY_BOX_REMIND_HOUR_UTC', 12)),
      },
      // Which bets count toward wagering: lost ones, and those cashed out at
      // this multiplier or above. A bet cashed out lower (1.01x, say) carries
      // next to no risk and would let a bonus be "bet" for free.
      wagering: {
        minCashoutMultiplier: Math.max(Number(getEnv('WAGER_MIN_CASHOUT', 1.5)) || 0, 0),
      },
      // Reporting sign-ups and deposits of players brought by AdsGram back
      // to it (services/AdConversions). Off without the account token.
      adsgram: {
        token: String(getEnv('ADSGRAM_TOKEN', '')).trim(),
        apiBaseUrl: String(getEnv('ADSGRAM_API_BASE_URL', 'https://api.adsgram.ai')).replace(/\/+$/, ''),
      },
      // Weekly prize draw for inviting friends (services/Raffle). One ticket
      // per invited friend who signed in through Telegram, deposited and bet
      // at least `friendMinWager`. The draw takes place only with at least
      // `minTickets` tickets; otherwise prize and tickets move to next week.
      raffle: {
        enabled: getBooleanEnv('RAFFLE_ENABLED', true),
        // A market collection ("market-<collection id>", see GiftMarket);
        // default Snoop Cigar, about 1,750 Stars (~$26) at Stars-only prices.
        prizeGiftId: getEnv('RAFFLE_PRIZE_GIFT_ID', 'market-6012435906336654262'),
        friendMinWager: Number(getEnv('RAFFLE_FRIEND_MIN_WAGER', 10)),
        minTickets: Number(getEnv('RAFFLE_MIN_TICKETS', 20)),
        // Draw time each week: day (0 = Sunday) and hour, UTC.
        drawWeekday: Number(getEnv('RAFFLE_DRAW_WEEKDAY', 0)),
        drawHourUtc: Number(getEnv('RAFFLE_DRAW_HOUR_UTC', 17)),
      },
      withdrawals: {
        // Minimums are in balance units. Every payout costs the platform a
        // network or provider fee, so tiny requests are not accepted.
        minTon: Number(getEnv('WITHDRAW_MIN_TON', 1)),
        minCryptoBot: Number(getEnv('WITHDRAW_MIN_CRYPTOBOT', 1)),
        cryptoBotAsset: String(getEnv('WITHDRAW_CRYPTOBOT_ASSET', 'USDT')).toUpperCase(),
        // Stars bought on Fragment for the player's @username (through
        // services/StarsTreasury, so only while it can buy). The price per
        // Star in dollars; Stars cost the platform about 0.0163 $.
        stars: {
          enabled: getBooleanEnv('WITHDRAW_STARS_ENABLED', true),
          usdPerStar: Number(getEnv('WITHDRAW_STARS_USD_PER_STAR', 0.018)),
          // Fragment sells from 50 Stars.
          min: Math.max(50, Number(getEnv('WITHDRAW_STARS_MIN', 50))),
          max: Number(getEnv('WITHDRAW_STARS_MAX', 5000)),
        },
      },
      deposits: {
        walletTtlMinutes: Number(getEnv('DEPOSIT_WALLET_TTL_MINUTES', 30)),
        cryptoBotTtlMinutes: Number(getEnv('DEPOSIT_CRYPTOBOT_TTL_MINUTES', 60)),
        maxBalanceAmount: Number(getEnv('DEPOSIT_MAX_BALANCE_AMOUNT', 100000)),
        // Stars bought through Apple or Google can be refunded by the store
        // for a while, and Telegram then takes them back from the bot. What
        // a player deposited in Stars can be bet at once but withdrawn only
        // after this many days (0: at once).
        starsHoldDays: Math.max(Number(getEnv('DEPOSIT_STARS_HOLD_DAYS', 21)), 0),
      },
      // USDT sent straight from an exchange to the player's own address
      // (services/ChainDeposits). BSC: our own addresses, derived from one
      // key; TRON: a gateway's addresses (later).
      chainDeposits: {
        enabled: getBooleanEnv('CHAIN_DEPOSITS_ENABLED', false),
        // Smaller payments wait until the address has received this much.
        minUsdt: Number(getEnv('CHAIN_DEPOSIT_MIN_USDT', 1)),
        pollMs: Number(getEnv('CHAIN_DEPOSITS_POLL_MS', 15000)),
        // Networks switched on but not set up yet (no provider keys) are
        // still shown in the cashier as "coming soon".
        showComingSoon: getBooleanEnv('CHAIN_DEPOSITS_SHOW_COMING_SOON', false),
        bsc: {
          enabled: getBooleanEnv('BSC_DEPOSITS_ENABLED', true),
          rpcUrl: getEnv('BSC_RPC_URL', 'https://bsc-rpc.publicnode.com'),
          usdtContract: getEnv('BSC_USDT_CONTRACT', '0x55d398326f99059fF775485246999027B3197955'),
          usdtDecimals: 18,
          // Blocks (about 0.75 s each) before a payment counts.
          confirmations: Number(getEnv('BSC_CONFIRMATIONS', 15)),
          // The extended PUBLIC key at m/44'/60'/0'/0: addresses are made
          // from it; the private key is only for collecting the money.
          xpub: getEnv('BSC_DEPOSIT_XPUB', ''),
          blockRange: Number(getEnv('BSC_LOG_BLOCK_RANGE', 1000)),
          // Where the watcher starts on its first run (0: a little before now).
          startBlock: Number(getEnv('BSC_START_BLOCK', 0)),
        },
        // TRON (TRC20 USDT) through CCPayment's permanent addresses: they
        // collect the money; it lands on our merchant balance there.
        tron: {
          enabled: getBooleanEnv('TRON_DEPOSITS_ENABLED', true),
          // CCPayment's name of the chain.
          chain: getEnv('CCPAYMENT_TRON_CHAIN', 'TRX'),
        },
        ccpayment: {
          appId: getEnv('CCPAYMENT_APP_ID', ''),
          appSecret: getEnv('CCPAYMENT_APP_SECRET', ''),
          // Prefix of the player references sent to CCPayment ("user-" in
          // production; another one, e.g. "dev-user-", on a developer's machine).
          referencePrefix: getEnv('CCPAYMENT_REFERENCE_PREFIX', 'user-'),
          baseUrl: getEnv('CCPAYMENT_API_BASE_URL', 'https://ccpayment.com/ccpayment/v2'),
        },
      },
      ton: {
        ...config.ton,
        mnemonic: getRequiredEnv('TON_MNEMONIC', config.ton.mnemonic),
        network: getEnv('TON_NETWORK', config.ton.network),
        apiBaseUrl: getEnv('TON_API_BASE_URL', config.ton.apiBaseUrl),
        // The treasury's wallet version (services/TonTreasury): "v3r2" or
        // "v5r1" (W5, needed for Fragment API). The same words give another
        // address for each version; earlier versions listed in
        // TON_LEGACY_WALLET_VERSIONS ("v3r2") are still watched for deposits.
        walletVersion: getEnv('TON_WALLET_VERSION', 'v3r2'),
        // The network client for payouts and Stars payments (default:
        // toncenter of TON_NETWORK); an API key lifts its rate limit.
        rpcEndpoint: getEnv('TON_RPC_ENDPOINT', ''),
        apiKey: getEnv('TONCENTER_API_KEY', ''),
        legacyWalletVersions: getEnv('TON_LEGACY_WALLET_VERSIONS', ''),
        // USDT's master contract (the token's address); mainnet USDT unless
        // set. Empty on testnet: no USDT there.
        usdtMaster: getEnv('TON_USDT_MASTER', getEnv('TON_NETWORK', config.ton.network) === 'mainnet' ? 'EQCxE6mUtQJKFnGfaROTKOt1lZbDiiX1kCixRv7Nw2Id_sDs' : ''),
      },
      // Buying Stars for the gift market account through Fragment API
      // (services/StarsTreasury), paid in TON from the treasury (W5 only).
      // Off until switched on; every purchase is capped.
      starsTreasury: {
        enabled: getBooleanEnv('STARS_TREASURY_ENABLED', false),
        baseUrl: getEnv('FRAGMENT_API_BASE_URL', 'https://api.fragment-api.net'),
        // Who receives the Stars: the gift market account's username.
        recipient: getEnv('STARS_TREASURY_RECIPIENT', ''),
        // Most TON one order may cost, and per day.
        maxTonPerOrder: Number(getEnv('STARS_TREASURY_MAX_TON_PER_ORDER', 20)),
        maxTonPerDay: Number(getEnv('STARS_TREASURY_MAX_TON_PER_DAY', 60)),
        // The service's fee above Fragment's price, at most (no-KYC: 3%).
        maxFeePercent: Number(getEnv('STARS_TREASURY_MAX_FEE_PERCENT', 4)),
        // The most one Star may cost, all in, in dollars at the current TON
        // price (Fragment sells at about 0.015 $, Telegram's own price is
        // about 0.02 $): a guard against a wrong price. No TON price: no
        // payment.
        maxUsdPerStar: Number(getEnv('STARS_TREASURY_MAX_USD_PER_STAR', 0.018)),
        minStars: 50,
        maxStars: Number(getEnv('STARS_TREASURY_MAX_STARS', 10000)),
        // Who sells the Stars:
        //   "fragment-api"       fragment-api.net, no-KYC 3%, GRAM only;
        //                        signed by the treasury itself
        //   "fragment-stars-api" fragment-api.space, no-KYC 0.25%, USDT or
        //                        GRAM; signed by the service with the seed of
        //                        a separate, nearly empty payment wallet,
        //                        funded from the treasury per order
        provider: getEnv('STARS_TREASURY_PROVIDER', 'fragment-api'),
        starsApi: {
          baseUrl: getEnv('FRAGMENT_STARS_API_BASE_URL', 'https://api.fragment-api.space'),
          // "usdt_ton" (USDT on TON; the service's fee in GRAM) or "ton".
          paymentMethod: getEnv('FRAGMENT_STARS_API_PAYMENT', 'usdt_ton'),
          // The payment wallet: its own 24 words, never the treasury's.
          // Its seed goes to the service with every purchase.
          walletMnemonic: getEnv('STARS_PAYMENT_WALLET_MNEMONIC', ''),
          walletVersion: getEnv('STARS_PAYMENT_WALLET_VERSION', 'v5r1'),
          // GRAM kept on the payment wallet for gas and the service's fee
          // (collected once it reaches 1 GRAM).
          gramFloat: Number(getEnv('STARS_PAYMENT_WALLET_GRAM', 1.2)),
          // Sent above the quoted price, for a small move of the price; the
          // rest comes back to the treasury after the purchase.
          bufferPercent: Number(getEnv('STARS_PAYMENT_BUFFER_PERCENT', 1)),
        },
      }
    };
  }
};

module.exports = Index;
