const test = require('node:test');
const assert = require('node:assert/strict');

process.env.NODE_ENV = 'test';
process.env.DB_NAME = process.env.DB_NAME || 'platform_test';

const Config = require('../services/Config');
const { ensureTestDatabase } = require('./helpers/test-db');

let Storage;
let server;
let http;
let Transactions;

function uniqueEmail(prefix) {
  return `${prefix}-${Date.now()}-${Math.random().toString(16).slice(2)}@example.com`;
}

async function signUpUser(email, extra = {}) {
  const response = await http.request('/auth/sign_up', {
    method: 'POST',
    json: {
      email,
      password: 'Password123',
      name: extra.name || email.split('@')[0],
      referrerId: extra.referrerId,
      referrerLinkId: extra.referrerLinkId,
    }
  });

  return {
    ...response,
    sessionCookie: require('./helpers/http').extractSessionCookie(response.cookies)
  };
}

test.before(async () => {
  await ensureTestDatabase();

  Storage = require('../services/Storage');
  await Storage.reset();

  const app = require('../app').createApp();
  server = require('http').createServer(app);
  http = await require('./helpers/http').createHttpClient(server);
  Transactions = require('../controllers/Transactions');
});

test.after(async () => {
  if (http) {
    await http.close();
  }

  if (Storage?.db?.sequelize) {
    await Storage.db.sequelize.close();
  }
});

test('auth flow supports sign up, identify, sign out and sign in', async () => {
  const email = uniqueEmail('auth-user');
  const signUpResponse = await signUpUser(email, { name: 'Auth User' });

  assert.equal(signUpResponse.status, 200);
  assert.equal(signUpResponse.body.email, email);
  assert.equal(signUpResponse.body.balance, 100);
  assert.ok(signUpResponse.sessionCookie);

  const identifyResponse = await http.request('/auth/identify', {
    cookie: signUpResponse.sessionCookie
  });

  assert.equal(identifyResponse.status, 200);
  assert.equal(identifyResponse.body.email, email);
  assert.equal(identifyResponse.body.balance, 100);

  const signOutResponse = await http.request('/auth/sign_out', {
    method: 'POST',
    cookie: signUpResponse.sessionCookie,
  });

  assert.equal(signOutResponse.status, 200);

  const identifyAfterSignOut = await http.request('/auth/identify', {
    cookie: signUpResponse.sessionCookie
  });

  assert.equal(identifyAfterSignOut.status, 401);

  const signInResponse = await http.request('/auth/sign_in', {
    method: 'POST',
    json: {
      email,
      password: 'Password123',
    }
  });

  assert.equal(signInResponse.status, 200);
  assert.equal(signInResponse.body.email, email);
});

test('local auth cookies stay compatible with non-HTTPS development', async () => {
  const signUpResponse = await signUpUser(uniqueEmail('cookie-user'));
  const sessionCookieHeader = signUpResponse.cookies.find((cookie) => cookie.startsWith('session='));

  assert.ok(sessionCookieHeader);
  assert.equal(sessionCookieHeader.includes('Secure'), false);
  assert.equal(sessionCookieHeader.includes('SameSite=Lax'), true);
});

test('localhost https frontend origin receives a cross-site compatible auth cookie', async () => {
  const response = await http.request('/auth/sign_up', {
    method: 'POST',
    headers: {
      origin: 'https://localhost:8080',
    },
    json: {
      email: uniqueEmail('https-local-user'),
      password: 'Password123',
      name: 'Https Local User',
    }
  });

  const sessionCookieHeader = response.cookies.find((cookie) => cookie.startsWith('session='));

  assert.equal(response.status, 200);
  assert.ok(sessionCookieHeader);
  assert.equal(sessionCookieHeader.includes('Secure'), true);
  assert.equal(sessionCookieHeader.includes('SameSite=None'), true);
});

test('transactions flow supports transfer and history', async () => {
  const sender = await signUpUser(uniqueEmail('sender'));
  const recipient = await signUpUser(uniqueEmail('recipient'));

  const transferResponse = await http.request('/transactions/transfer', {
    method: 'POST',
    cookie: sender.sessionCookie,
    json: {
      target: recipient.body.id,
      value: 25,
    }
  });

  assert.equal(transferResponse.status, 200);
  assert.equal(transferResponse.body.balance, 75);
  assert.equal(transferResponse.body.transaction.reason, 'transfer');

  const senderHistory = await http.request('/transactions/history', {
    cookie: sender.sessionCookie
  });
  const recipientHistory = await http.request('/transactions/history', {
    cookie: recipient.sessionCookie
  });

  assert.equal(senderHistory.status, 200);
  assert.equal(recipientHistory.status, 200);
  assert.equal(senderHistory.body.some((item) => item.reason === 'transfer' && item.type === 'decrease'), true);
  assert.equal(recipientHistory.body.some((item) => item.reason === 'transfer' && item.type === 'increase'), true);
});

test('referrals flow returns stats and collects pending rewards', async () => {
  const referrer = await signUpUser(uniqueEmail('referrer'));
  const referral = await signUpUser(uniqueEmail('referral'), {
    referrerId: String(referrer.body.id)
  });

  await Transactions.increase(referrer.body.id, 12.5, 'rakeback', { source: referral.body.id }, false);

  const statsBeforeCollect = await http.request('/refs/stats', {
    cookie: referrer.sessionCookie
  });

  assert.equal(statsBeforeCollect.status, 200);
  assert.equal(statsBeforeCollect.body.uncollectedTotal, 12.5);

  const referralsList = await http.request('/refs/referrals', {
    cookie: referrer.sessionCookie
  });

  assert.equal(referralsList.status, 200);
  assert.equal(referralsList.body.some((item) => item.id === referral.body.id && item.earnings === 12.5), true);

  const collectResponse = await http.request('/refs/collect', {
    method: 'POST',
    cookie: referrer.sessionCookie
  });

  assert.equal(collectResponse.status, 200);
  assert.equal(collectResponse.body.unclaimed_balance, 0);
});

test('admin routes are protected and available to admin users', async () => {
  const regularUser = await signUpUser(uniqueEmail('regular-user'));

  const deniedResponse = await http.request('/admin/transactions/history', {
    cookie: regularUser.sessionCookie
  });

  assert.equal(deniedResponse.status, 403);

  const adminSignIn = await http.request('/auth/sign_in', {
    method: 'POST',
    json: {
      email: 'admin@admin.com',
      password: 'Admin12345',
    }
  });

  const adminCookie = require('./helpers/http').extractSessionCookie(adminSignIn.cookies);
  assert.equal(adminSignIn.status, 200);
  assert.ok(adminCookie);

  const historyResponse = await http.request('/admin/transactions/history', {
    cookie: adminCookie
  });

  assert.equal(historyResponse.status, 200);
  assert.ok(Array.isArray(historyResponse.body));
});

test('seeded admin account cannot be claimed with a new password', async () => {
  const response = await http.request('/auth/sign_in', {
    method: 'POST',
    json: {
      email: 'admin@admin.com',
      password: 'NotTheSeededPassword123',
    }
  });

  assert.equal(response.status, 401);
  assert.equal(response.body.error, 'Invalid email or password');
});

test('health endpoints report liveness and readiness', async () => {
  const liveResponse = await http.request('/health/live');
  const readyResponse = await http.request('/health/ready');

  assert.equal(liveResponse.status, 200);
  assert.equal(readyResponse.status, 200);
  assert.equal(liveResponse.body.status, 'ok');
  assert.equal(readyResponse.body.status, 'ready');
  assert.equal(readyResponse.body.database, 'ok');
});

test('cors preflight allows configured wildcard tunnel origins', async () => {
  const previousOrigins = process.env.CORS_ALLOWED_ORIGINS;
  process.env.CORS_ALLOWED_ORIGINS = 'https://*.ngrok-free.dev';
  Config.init();

  const app = require('../app').createApp();
  const corsServer = require('http').createServer(app);
  const corsHttp = await require('./helpers/http').createHttpClient(corsServer);

  try {
    const response = await corsHttp.request('/auth/identify', {
      method: 'OPTIONS',
      headers: {
        origin: 'https://fulgent-serenity-nonegregious.ngrok-free.dev',
        'access-control-request-method': 'GET',
      }
    });

    assert.equal(response.status, 204);
    assert.equal(response.headers.get('access-control-allow-origin'), 'https://fulgent-serenity-nonegregious.ngrok-free.dev');
    assert.equal(response.headers.get('access-control-allow-credentials'), 'true');
  } finally {
    await corsHttp.close();
    process.env.CORS_ALLOWED_ORIGINS = previousOrigins;
    Config.init();
  }
});
