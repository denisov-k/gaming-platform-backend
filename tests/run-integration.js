const assert = require('node:assert/strict');

process.env.NODE_ENV = 'test';
process.env.DB_NAME = process.env.DB_NAME || 'platform_test';

const { ensureTestDatabase } = require('./helpers/test-db');
const { createHttpClient, extractSessionCookie } = require('./helpers/http');

let Storage;
let server;
let http;
let Transactions;
let TelegramPayments;
let CryptoBotPayments;
let Pricing;
const results = [];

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
    sessionCookie: extractSessionCookie(response.cookies)
  };
}

async function signInAdmin() {
  const response = await http.request('/auth/sign_in', {
    method: 'POST',
    json: {
      email: 'admin@admin.com',
      password: 'Admin12345',
    }
  });

  return {
    ...response,
    sessionCookie: extractSessionCookie(response.cookies)
  };
}

async function setup() {
  await ensureTestDatabase();

  Storage = require('../services/Storage');
  await Storage.reset();

  const app = require('../app').createApp();
  server = require('http').createServer(app);
  http = await createHttpClient(server);
  Transactions = require('../controllers/Transactions');
  TelegramPayments = require('../services/TelegramPayments');
  CryptoBotPayments = require('../services/CryptoBotPayments');
  Pricing = require('../services/Pricing');
}

async function teardown() {
  if (http) {
    await http.close();
  }

  if (Storage?.db?.sequelize) {
    await Storage.db.sequelize.close();
  }
}

async function runTest(name, fn) {
  try {
    await fn();
    results.push({ name, status: 'ok' });
    console.log(`PASS ${name}`);
  } catch (error) {
    results.push({ name, status: 'fail', error });
    console.error(`FAIL ${name}`);
    console.error(error);
  }
}

async function main() {
  await setup();

  await runTest('auth flow supports sign up, identify, sign out and sign in', async () => {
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

  await runTest('transactions flow supports transfer and history', async () => {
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
    assert.equal(transferResponse.body.transaction.reason, 'transfer');

    const senderIdentify = await http.request('/auth/identify', {
      cookie: sender.sessionCookie
    });
    const recipientIdentify = await http.request('/auth/identify', {
      cookie: recipient.sessionCookie
    });

    assert.equal(senderIdentify.status, 200);
    assert.equal(recipientIdentify.status, 200);
    assert.equal(senderIdentify.body.balance, 75);
    assert.equal(recipientIdentify.body.balance, 125);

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

  await runTest('withdraw requests support moderation approval and rejection', async () => {
    const approvingUser = await signUpUser(uniqueEmail('withdraw-approve'));
    const rejectingUser = await signUpUser(uniqueEmail('withdraw-reject'));
    const admin = await signInAdmin();

    assert.equal(admin.status, 200);
    assert.ok(admin.sessionCookie);

    const approveRequest = await http.request('/transactions/withdraw', {
      method: 'POST',
      cookie: approvingUser.sessionCookie,
      json: {
        value: 40,
        address: 'UQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAJKZ'
      }
    });

    assert.equal(approveRequest.status, 200);
    assert.equal(approveRequest.body.transaction.status, 'pending');
    assert.equal(approveRequest.body.balance, 60);

    const approveIdentify = await http.request('/auth/identify', {
      cookie: approvingUser.sessionCookie
    });

    assert.equal(approveIdentify.status, 200);
    assert.equal(approveIdentify.body.balance, 60);

    const originalWithdraw = Transactions.withdraw.bind(Transactions);
    Transactions.withdraw = async (transaction) => {
      assert.equal(transaction.reason_data.payout_address, 'UQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAJKZ');
    };

    try {
      const executeResponse = await http.request('/admin/transactions/execute', {
        method: 'POST',
        cookie: admin.sessionCookie,
        json: {
          id: approveRequest.body.transaction.id
        }
      });

      assert.equal(executeResponse.status, 200);
      assert.equal(executeResponse.body.transaction.status, 'completed');
    } finally {
      Transactions.withdraw = originalWithdraw;
    }

    const rejectRequest = await http.request('/transactions/withdraw', {
      method: 'POST',
      cookie: rejectingUser.sessionCookie,
      json: {
        value: 25,
        address: 'UQBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB'
      }
    });

    assert.equal(rejectRequest.status, 200);
    assert.equal(rejectRequest.body.balance, 75);

    const rejectResponse = await http.request('/admin/transactions/reject', {
      method: 'POST',
      cookie: admin.sessionCookie,
      json: {
        id: rejectRequest.body.transaction.id
      }
    });

    assert.equal(rejectResponse.status, 200);
    assert.equal(rejectResponse.body.request.status, 'rejected');
    assert.equal(rejectResponse.body.refund.reason, 'withdraw_refund');
    assert.equal(rejectResponse.body.balance, 100);

    const rejectHistory = await http.request('/transactions/history', {
      cookie: rejectingUser.sessionCookie
    });

    assert.equal(rejectHistory.status, 200);
    assert.equal(rejectHistory.body.some((item) => item.reason === 'withdraw' && item.status === 'rejected'), true);
    assert.equal(rejectHistory.body.some((item) => item.reason === 'withdraw_refund' && item.status === 'completed'), true);
  });

  await runTest('referrals flow returns stats and collects pending rewards', async () => {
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

  await runTest('deposit flow creates a Telegram invoice for Telegram users', async () => {
    const telegramUser = await signUpUser(uniqueEmail('telegram-user'));

    await Storage.db.user.update(
      {
        telegram_id: 777001
      },
      {
        where: {
          id: telegramUser.body.id
        }
      }
    );

    const originalCallBotApi = TelegramPayments.callBotApi.bind(TelegramPayments);
    const originalGetQuote = Pricing.getQuote.bind(Pricing);
    Pricing.getQuote = async (balanceAmount) => ({
      balanceAmount: Number(balanceAmount),
      usdAmount: Number(balanceAmount),
      updatedAt: new Date().toISOString(),
      methods: {
        stars: { amount: Number(balanceAmount), currency: 'XTR' },
        wallet: { amount: Number(balanceAmount), currency: 'TON' },
        cryptobot: {
          TON: { amount: Number(balanceAmount), currency: 'TON' },
          USDT: { amount: Number(balanceAmount), currency: 'USDT' },
          TRX: { amount: Number(balanceAmount), currency: 'TRX' },
        }
      }
    });
    TelegramPayments.callBotApi = async (method) => {
      assert.equal(method, 'createInvoiceLink');
      return 'https://t.me/invoice/test-link';
    };

    try {
      const response = await http.request('/transactions/deposit', {
        method: 'POST',
        cookie: telegramUser.sessionCookie,
        json: {
          balanceAmount: 25
        }
      });

      assert.equal(response.status, 200);
      assert.equal(response.body.invoiceUrl, 'https://t.me/invoice/test-link');
      assert.equal(response.body.amount, 25);
      assert.equal(response.body.balanceAmount, 25);
      assert.equal(response.body.currency, 'XTR');
    } finally {
      Pricing.getQuote = originalGetQuote;
      TelegramPayments.callBotApi = originalCallBotApi;
    }
  });

  await runTest('wallet top-up flow supports wallet binding and deposit request creation', async () => {
    const walletUser = await signUpUser(uniqueEmail('wallet-user'));
    const originalGetQuote = Pricing.getQuote.bind(Pricing);
    Pricing.getQuote = async (balanceAmount) => ({
      balanceAmount: Number(balanceAmount),
      usdAmount: Number(balanceAmount),
      updatedAt: new Date().toISOString(),
      methods: {
        stars: { amount: Number(balanceAmount), currency: 'XTR' },
        wallet: { amount: Number(balanceAmount), currency: 'TON' },
        cryptobot: {
          TON: { amount: Number(balanceAmount), currency: 'TON' },
          USDT: { amount: Number(balanceAmount), currency: 'USDT' },
          TRX: { amount: Number(balanceAmount), currency: 'TRX' },
        }
      }
    });

    try {
      const connectResponse = await http.request('/transactions/wallet/connect', {
        method: 'POST',
        cookie: walletUser.sessionCookie,
        json: {
          address: 'UQCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC',
          chain: 0,
          publicKey: 'wallet-public-key',
          walletStateInit: 'wallet-state-init'
        }
      });

      assert.equal(connectResponse.status, 200);
      assert.equal(connectResponse.body.address, 'UQCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC');

      const depositRequest = await http.request('/transactions/deposit/wallet', {
        method: 'POST',
        cookie: walletUser.sessionCookie,
        json: {
          balanceAmount: 15.5
        }
      });

      assert.equal(depositRequest.status, 200);
      assert.equal(depositRequest.body.transaction.reason, 'deposit_wallet');
      assert.equal(depositRequest.body.transaction.status, 'pending');
      assert.ok(depositRequest.body.memo.startsWith('topup:'));
      assert.ok(typeof depositRequest.body.treasuryAddress === 'string');
    } finally {
      Pricing.getQuote = originalGetQuote;
    }
  });

  await runTest('deposit flow creates a Crypto Bot invoice', async () => {
    const cryptoUser = await signUpUser(uniqueEmail('crypto-user'));

    const originalCreateDepositInvoice = CryptoBotPayments.createDepositInvoice.bind(CryptoBotPayments);
    CryptoBotPayments.createDepositInvoice = async (userId, balanceAmount, asset) => {
      assert.equal(userId, cryptoUser.body.id);
      assert.equal(balanceAmount, 20);
      assert.equal(asset, 'TON');
      return {
        transaction: {
          id: 999,
          reason: 'deposit_cryptobot',
          status: 'pending'
        },
        invoice: {
          invoice_id: 555,
          pay_url: 'https://t.me/CryptoBot?start=invoice-test'
        }
      };
    };

    try {
      const response = await http.request('/transactions/deposit/cryptobot', {
        method: 'POST',
        cookie: cryptoUser.sessionCookie,
        json: {
          balanceAmount: 20,
          asset: 'TON'
        }
      });

      assert.equal(response.status, 200);
      assert.equal(response.body.transaction.reason, 'deposit_cryptobot');
      assert.equal(response.body.invoice.invoice_id, 555);
    } finally {
      CryptoBotPayments.createDepositInvoice = originalCreateDepositInvoice;
    }
  });

  await runTest('admin routes are protected and available to admin users', async () => {
    const regularUser = await signUpUser(uniqueEmail('regular-user'));

    const deniedResponse = await http.request('/admin/transactions/history', {
      cookie: regularUser.sessionCookie
    });

    assert.equal(deniedResponse.status, 403);

    const adminSignIn = await signInAdmin();
    const adminCookie = adminSignIn.sessionCookie;
    assert.equal(adminSignIn.status, 200);
    assert.ok(adminCookie);

    const historyResponse = await http.request('/admin/transactions/history', {
      cookie: adminCookie
    });

    assert.equal(historyResponse.status, 200);
    assert.ok(Array.isArray(historyResponse.body));
  });

  await runTest('health endpoints report liveness and readiness', async () => {
    const liveResponse = await http.request('/health/live');
    const readyResponse = await http.request('/health/ready');

    assert.equal(liveResponse.status, 200);
    assert.equal(readyResponse.status, 200);
    assert.equal(liveResponse.body.status, 'ok');
    assert.equal(readyResponse.body.status, 'ready');
    assert.equal(readyResponse.body.database, 'ok');
  });

  await teardown();

  const failed = results.filter((result) => result.status === 'fail');
  console.log(`\n${results.length - failed.length}/${results.length} tests passed`);

  if (failed.length > 0) {
    process.exit(1);
  }
}

main().catch(async (error) => {
  console.error(error);
  try {
    await teardown();
  } catch (_teardownError) {
    // no-op
  }
  process.exit(1);
});
