const assert = require('node:assert/strict');

process.env.NODE_ENV = 'test';
process.env.DB_NAME = process.env.DB_NAME || 'platform_test';
// The suite's balances start from a sign-up bonus of 100 (0 in production by
// default; the "registration bonus" test checks that).
process.env.REGISTRATION_BONUS = process.env.REGISTRATION_BONUS || '100';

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

// TON is paid only to the wallet linked to the account.
async function linkWallet(cookie, address) {
  const response = await http.request('/transactions/wallet/connect', {
    method: 'POST',
    cookie,
    json: { address, chain: 0, publicKey: 'test-public-key', walletStateInit: 'test-state-init' }
  });
  assert.equal(response.status, 200);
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

  await runTest('players cannot send balance to each other; history works', async () => {
    const sender = await signUpUser(uniqueEmail('sender'));
    const recipient = await signUpUser(uniqueEmail('recipient'));

    const transferResponse = await http.request('/transactions/transfer', {
      method: 'POST',
      cookie: sender.sessionCookie,
      json: { target: recipient.body.id, value: 25 }
    });

    assert.equal(transferResponse.status, 404);
    assert.equal((await Transactions.getBalanceState(sender.body.id)).balance, 100);
    assert.equal((await Transactions.getBalanceState(recipient.body.id)).balance, 100);

    const senderHistory = await http.request('/transactions/history', { cookie: sender.sessionCookie });
    assert.equal(senderHistory.status, 200);
    assert.equal(senderHistory.body.some((item) => item.reason === 'registration'), true);
  });

  await runTest('withdraw requests support moderation approval and rejection', async () => {
    const approvingUser = await signUpUser(uniqueEmail('withdraw-approve'));
    const rejectingUser = await signUpUser(uniqueEmail('withdraw-reject'));
    const admin = await signInAdmin();

    assert.equal(admin.status, 200);
    assert.ok(admin.sessionCookie);

    await linkWallet(approvingUser.sessionCookie, 'UQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAJKZ');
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
    const originalFetchMarketRates = Pricing.fetchMarketRates.bind(Pricing);
    const sentPayouts = [];
    // TON at $5: a 40-unit ($40) request must pay out 8 TON, not 40.
    Pricing.cache = null;
    Pricing.lastFailureAt = 0;
    Pricing.fetchMarketRates = async () => ({
      updatedAt: new Date().toISOString(),
      assets: { TON: { usd: 5 }, USDT: { usd: 1 }, TRX: { usd: 0.25 } }
    });
    Transactions.withdraw = async (transaction, tonAmount) => {
      assert.equal(transaction.reason_data.payout_address, 'UQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAJKZ');
      sentPayouts.push(tonAmount);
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
      assert.deepEqual(sentPayouts, [8]);
      assert.equal(executeResponse.body.transaction.reason_data.payout_amount, 8);
      assert.equal(executeResponse.body.transaction.reason_data.payout_currency, 'TON');
      assert.equal(executeResponse.body.transaction.reason_data.payout_rate_usd, 5);

      // Payouts round down and never use stale rates.
      assert.equal((await Pricing.getPayoutQuote(10)).amount, 2);
      assert.equal((await Pricing.getPayoutQuote(0.07)).amount, 0.014);
      Pricing.fetchMarketRates = async () => ({
        updatedAt: new Date().toISOString(),
        assets: { TON: { usd: 3 }, USDT: { usd: 1 }, TRX: { usd: 0.25 } }
      });
      Pricing.cache = null;
      assert.equal((await Pricing.getPayoutQuote(10)).amount, 3.3333);

      Pricing.cache.fetchedAt = Date.now() - 120_000;
      Pricing.fetchMarketRates = async () => { throw new Error('provider down'); };
      await assert.rejects(() => Pricing.getPayoutQuote(10), (error) => error.status === 503);
      // The same two-minute-old rates are still good enough for a deposit quote.
      assert.equal((await Pricing.getQuote(10)).ratesAvailable, true);
    } finally {
      Transactions.withdraw = originalWithdraw;
      Pricing.fetchMarketRates = originalFetchMarketRates;
      Pricing.cache = null;
      Pricing.lastFailureAt = 0;
    }

    await linkWallet(rejectingUser.sessionCookie, 'UQBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB');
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

  await runTest('a withdrawal payout is never sent twice', async () => {
    const admin = await signInAdmin();
    const Wallet = require('../controllers/Wallet');
    const originalWithdraw = Transactions.withdraw.bind(Transactions);
    const originalFetchMarketRates = Pricing.fetchMarketRates.bind(Pricing);
    const originalGetBalanceState = Transactions.getBalanceState;
    const originalFind = Wallet.findOutgoingByComment;
    const sent = [];
    let behaviour = 'ok';
    let onChain = null;

    Pricing.cache = null;
    Pricing.lastFailureAt = 0;
    Pricing.fetchMarketRates = async () => ({
      updatedAt: new Date().toISOString(),
      assets: { TON: { usd: 5 }, USDT: { usd: 1 }, TRX: { usd: 0.25 } }
    });
    Transactions.withdraw = async (transaction, tonAmount) => {
      if (behaviour === 'refused') {
        throw new Error('wallet unreachable before sending');
      }

      await new Promise((resolve) => setTimeout(resolve, 100));
      sent.push(transaction.id);

      if (behaviour === 'timeout') {
        const error = new Error('The TON transfer was not confirmed in time');
        error.payoutMayHaveBeenSent = true;
        throw error;
      }
    };
    Wallet.findOutgoingByComment = async (_account, comment) => (onChain === comment ? { hash: 'abc', lt: '1' } : null);

    const request = async (path, json) => http.request(path, { method: 'POST', cookie: admin.sessionCookie, json });
    const requestWithdraw = async () => {
      const player = await signUpUser(uniqueEmail('double-payout'));
      const address = `UQ${String(player.body.id).padStart(46, 'A')}`;
      await linkWallet(player.sessionCookie, address);
      const response = await http.request('/transactions/withdraw', {
        method: 'POST',
        cookie: player.sessionCookie,
        json: { value: 20, address }
      });
      assert.equal(response.status, 200);
      return response.body.transaction.id;
    };
    const statusOf = async (id) => (await Storage.db.transaction.findByPk(id)).reason_data;
    const codeOf = (response) => response.body?.details?.find((detail) => detail.path === 'code')?.message;

    try {
      // Two admins approve at once: one payout.
      const raced = await requestWithdraw();
      const [first, second] = await Promise.all([
        request('/admin/transactions/execute', { id: raced }),
        request('/admin/transactions/execute', { id: raced }),
      ]);
      assert.deepEqual([first.status, second.status].sort(), [200, 409]);
      assert.deepEqual(sent, [raced]);
      assert.equal((await request('/admin/transactions/execute', { id: raced })).status, 409);
      assert.equal((await statusOf(raced)).payout_comment, `Withdrawal #${raced}`);

      // Failed before anything left: back to pending, can be approved again.
      const refused = await requestWithdraw();
      behaviour = 'refused';
      assert.equal((await request('/admin/transactions/execute', { id: refused })).status, 500);
      assert.equal((await statusOf(refused)).status, 'pending');
      assert.match((await statusOf(refused)).payout_error, /before sending/);
      behaviour = 'ok';
      assert.equal((await request('/admin/transactions/execute', { id: refused })).status, 200);
      assert.equal(sent.filter((id) => id === refused).length, 1);

      // Outcome unknown: stays processing, cannot be re-sent or refunded.
      const unknown = await requestWithdraw();
      behaviour = 'timeout';
      const timedOut = await request('/admin/transactions/execute', { id: unknown });
      assert.equal(timedOut.status, 409);
      assert.equal(codeOf(timedOut), 'payout_uncertain');
      assert.equal((await statusOf(unknown)).status, 'processing');
      behaviour = 'ok';
      const again = await request('/admin/transactions/execute', { id: unknown });
      assert.equal(codeOf(again), 'payout_processing');
      assert.equal(codeOf(await request('/admin/transactions/reject', { id: unknown })), 'payout_processing');
      assert.equal(sent.filter((id) => id === unknown).length, 1);

      // It is on chain: "not sent" is refused, "sent" completes it.
      onChain = `Withdrawal #${unknown}`;
      const check = await request('/admin/transactions/check', { id: unknown });
      assert.equal(check.status, 200);
      assert.equal(check.body.found, true);
      assert.equal(codeOf(await request('/admin/transactions/resolve', { id: unknown, outcome: 'not_sent' })), 'payout_found');
      const resolved = await request('/admin/transactions/resolve', { id: unknown, outcome: 'sent' });
      assert.equal(resolved.status, 200);
      assert.equal(resolved.body.transaction.status, 'completed');
      assert.equal(resolved.body.transaction.reason_data.payout_tx_hash, 'abc');

      // Not on chain: "not sent" returns it to pending, then it can be rejected.
      const lost = await requestWithdraw();
      behaviour = 'timeout';
      await request('/admin/transactions/execute', { id: lost });
      const lostCheck = await request('/admin/transactions/check', { id: lost });
      assert.equal(lostCheck.body.found, false);
      assert.equal((await request('/admin/transactions/resolve', { id: lost, outcome: 'not_sent' })).status, 200);
      assert.equal((await statusOf(lost)).status, 'pending');
      assert.equal((await request('/admin/transactions/reject', { id: lost })).status, 200);

      // Sent, but the status could not be written: never sent again.
      const unrecorded = await requestWithdraw();
      behaviour = 'ok';
      Transactions.getBalanceState = async () => { throw new Error('database went away'); };
      const lostWrite = await request('/admin/transactions/execute', { id: unrecorded });
      Transactions.getBalanceState = originalGetBalanceState;
      assert.equal(codeOf(lostWrite), 'payout_sent_unrecorded');
      assert.equal((await statusOf(unrecorded)).status, 'processing');
      assert.equal(codeOf(await request('/admin/transactions/execute', { id: unrecorded })), 'payout_processing');
      assert.equal(sent.filter((id) => id === unrecorded).length, 1);
    } finally {
      Transactions.withdraw = originalWithdraw;
      Transactions.getBalanceState = originalGetBalanceState;
      Wallet.findOutgoingByComment = originalFind;
      Pricing.fetchMarketRates = originalFetchMarketRates;
      Pricing.cache = null;
      Pricing.lastFailureAt = 0;
    }
  });

  await runTest('withdrawals in Stars: priced per Star, bought for the player\'s @username on approval', async () => {
    const StarsTreasury = require('../services/StarsTreasury');
    const AppError = require('../services/HttpError');
    const ConfigData = require('../services/Config').data;
    const player = await signUpUser(uniqueEmail('withdraw-stars'));
    const admin = await signInAdmin();
    const userId = player.body.id;
    await Storage.db.user.update({ telegram_id: 777090 }, { where: { id: userId } });
    await Transactions.increase(userId, 10, 'win', {}, true);

    const saved = { ...ConfigData.withdrawals.stars };
    const original = { blocker: StarsTreasury.blocker, quote: StarsTreasury.quote, pay: StarsTreasury.pay, statusOf: StarsTreasury.statusOf };
    Object.assign(ConfigData.withdrawals.stars, { enabled: true, usdPerStar: 0.018, min: 50, max: 5000 });
    const bought = [];
    let payOutcome = 'success';
    StarsTreasury.blocker = async () => null;
    StarsTreasury.quote = async (stars, adminId, options) => {
      bought.push({ stars, recipient: options.recipient });
      return { id: 900 + bought.length, stars };
    };
    StarsTreasury.pay = async (id) => {
      if (payOutcome === 'refused') throw AppError.conflict('Fragment API: not enough TON');
      if (payOutcome === 'unclear') throw AppError.conflict('The payment may have been sent');
      return { id, ton_cost: 1.5, usdt_cost: null };
    };
    StarsTreasury.statusOf = async () => (payOutcome === 'refused' ? 'failed' : payOutcome === 'unclear' ? 'unknown' : 'success');

    const requestWithdraw = (json) => http.request('/transactions/withdraw', { method: 'POST', cookie: player.sessionCookie, json });
    const approve = (id) => http.request('/admin/transactions/execute', { method: 'POST', cookie: admin.sessionCookie, json: { id } });

    try {
      // No @username yet: offered as unavailable, and refused.
      let options = await http.request('/transactions/withdraw/options', { cookie: player.sessionCookie });
      assert.equal(options.body.methods.stars.available, false);
      assert.equal(options.body.methods.stars.username, null);
      let response = await requestWithdraw({ method: 'stars', stars: 100 });
      assert.equal(response.status, 409);
      assert.equal(response.body.details?.find((detail) => detail.path === 'code')?.message, 'username_required');

      await Storage.db.user.update({ telegram_username: 'stas_player' }, { where: { id: userId } });
      options = await http.request('/transactions/withdraw/options', { cookie: player.sessionCookie });
      assert.deepEqual(
        [options.body.methods.stars.available, options.body.methods.stars.username, options.body.methods.stars.min, options.body.methods.stars.usd_per_star],
        [true, 'stas_player', 50, 0.018]
      );

      // Below Fragment's minimum: refused.
      assert.equal((await requestWithdraw({ method: 'stars', stars: 49 })).status, 400);

      // 100 Stars at 0.018 $ = 1.80 off the balance.
      const before = Number((await Storage.db.user.findByPk(userId)).balance);
      response = await requestWithdraw({ method: 'stars', stars: 100 });
      assert.equal(response.status, 200);
      const id = response.body.transaction.id;
      let user = await Storage.db.user.findByPk(userId);
      assert.equal(Math.round((before - Number(user.balance)) * 100) / 100, 1.8);

      // Refused before payment: back to pending, nothing bought.
      payOutcome = 'refused';
      assert.equal((await approve(id)).status, 409);
      let request = await Storage.db.transaction.findByPk(id);
      assert.equal(request.reason_data.status, 'pending');

      // Paid: the Stars go to the player's current @username.
      await Storage.db.user.update({ telegram_username: 'stas_new' }, { where: { id: userId } });
      payOutcome = 'success';
      assert.equal((await approve(id)).status, 200);
      request = await Storage.db.transaction.findByPk(id);
      assert.equal(request.reason_data.status, 'completed');
      assert.deepEqual([request.reason_data.payout_currency, request.reason_data.payout_stars, request.reason_data.payout_username], ['STARS', 100, 'stas_new']);
      assert.deepEqual(bought.at(-1), { stars: 100, recipient: 'stas_new' });

      // An unclear payment is never paid again.
      const second = (await requestWithdraw({ method: 'stars', stars: 50 })).body.transaction.id;
      payOutcome = 'unclear';
      const unclear = await approve(second);
      assert.equal(unclear.status, 409);
      request = await Storage.db.transaction.findByPk(second);
      assert.equal(request.reason_data.status, 'processing');
      assert.equal(request.reason_data.payout_uncertain, true);

      // The moderators' list shows the Stars and the @username.
      const list = await http.request('/admin/withdrawals?status=completed', { cookie: admin.sessionCookie });
      const row = list.body.items.find((item) => item.id === id);
      assert.deepEqual([row.method, row.stars, row.stars_username], ['stars', 100, 'stas_new']);
    } finally {
      Object.assign(ConfigData.withdrawals.stars, saved);
      Object.assign(StarsTreasury, original);
    }
  });

  await runTest('withdrawals support Crypto Bot transfers and Telegram gifts', async () => {
    const player = await signUpUser(uniqueEmail('withdraw-methods'));
    const emailOnly = await signUpUser(uniqueEmail('withdraw-no-telegram'));
    const admin = await signInAdmin();
    const userId = player.body.id;

    await Storage.db.user.update({ telegram_id: 777003 }, { where: { id: userId } });
    await Transactions.increase(userId, 100, 'win', {}, true);

    const originalCallBotApi = TelegramPayments.callBotApi.bind(TelegramPayments);
    const originalCryptoCallApi = CryptoBotPayments.callApi.bind(CryptoBotPayments);
    const originalFetchMarketRates = Pricing.fetchMarketRates.bind(Pricing);
    const botCalls = [];
    const cryptoCalls = [];

    const originalDownloadFile = TelegramPayments.downloadFile.bind(TelegramPayments);
    TelegramPayments.giftsCache = null;
    TelegramPayments.giftImages.clear();
    TelegramPayments.downloadFile = async (filePath) => {
      assert.equal(filePath, 'stickers/bear.webp');
      return { buffer: Buffer.from('fake-image-bytes'), contentType: 'image/webp' };
    };
    TelegramPayments.callBotApi = async (method, payload) => {
      botCalls.push({ method, payload });

      if (method === 'getAvailableGifts') {
        return {
          gifts: [
            { id: 'gift-bear', sticker: { emoji: '🧸', thumbnail: { file_id: 'thumb-bear' } }, star_count: 15, upgrade_star_count: 25 },
            { id: 'gift-rose', sticker: { emoji: '🌹' }, star_count: 25, upgrade_star_count: 75 },
            { id: 'gift-plain', sticker: { emoji: '🎂' }, star_count: 50 },
            { id: 'gift-premium', sticker: { emoji: '💎' }, star_count: 10, upgrade_star_count: 25, is_premium: true },
            { id: 'gift-sold-out', sticker: { emoji: '🏆' }, star_count: 5, upgrade_star_count: 25, remaining_count: 0 },
          ]
        };
      }

      if (method === 'sendGift') {
        return true;
      }

      if (method === 'getFile') {
        assert.equal(payload.file_id, 'thumb-bear');
        return { file_path: 'stickers/bear.webp' };
      }

      throw new Error(`Unexpected bot call: ${method}`);
    };
    CryptoBotPayments.callApi = async (method, payload) => {
      cryptoCalls.push({ method, payload });
      return { transfer_id: 9001, status: 'completed' };
    };
    Pricing.cache = null;
    Pricing.lastFailureAt = 0;
    Pricing.fetchMarketRates = async () => ({
      updatedAt: new Date().toISOString(),
      assets: { TON: { usd: 4 }, USDT: { usd: 1 }, TRX: { usd: 0.25 } }
    });

    const requestWithdraw = (cookie, json) => http.request('/transactions/withdraw', { method: 'POST', cookie, json });
    const approve = (id) => http.request('/admin/transactions/execute', {
      method: 'POST',
      cookie: admin.sessionCookie,
      json: { id }
    });

    try {
      const options = await http.request('/transactions/withdraw/options?value=20', {
        cookie: player.sessionCookie
      });

      assert.equal(options.status, 200);
      assert.equal(options.body.methods.ton.estimate, 5);
      assert.equal(options.body.methods.cryptobot.available, true);
      assert.equal(options.body.methods.cryptobot.estimate, 20);
      // Only upgradable gifts are offered (not plain, premium-only or sold-out
      // ones), priced as gift + upgrade: 40 Stars at $0.015 = 0.60.
      assert.deepEqual(options.body.methods.gift.gifts, [
        { id: 'gift-bear', emoji: '🧸', image: 'media/gifts/gift-bear', starCount: 40, upgradeStarCount: 25, price: 0.6 },
        { id: 'gift-rose', emoji: '🌹', image: null, starCount: 100, upgradeStarCount: 75, price: 1.5 },
      ]);

      // Gift pictures are served by the platform, without a session, and only
      // for gifts that exist in Telegram's catalogue.
      const bearImage = await http.request('/media/gifts/gift-bear');
      assert.equal(bearImage.status, 200);
      assert.equal(bearImage.headers.get('content-type'), 'image/webp');
      assert.equal(bearImage.body, 'fake-image-bytes');
      assert.equal((await http.request('/media/gifts/gift-rose')).status, 404);
      assert.equal((await http.request('/media/gifts/unknown-gift')).status, 404);

      const emailOptions = await http.request('/transactions/withdraw/options', {
        cookie: emailOnly.sessionCookie
      });
      assert.equal(emailOptions.body.methods.cryptobot.available, false);
      assert.equal(emailOptions.body.methods.gift.available, false);

      // Validation.
      assert.equal((await requestWithdraw(player.sessionCookie, { method: 'ton', value: 0.5, address: 'UQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAJKZ' })).status, 400);
      // No address and no linked wallet: there is nowhere to pay TON.
      assert.equal((await requestWithdraw(player.sessionCookie, { method: 'ton', value: 5 })).status, 409);
      assert.equal((await requestWithdraw(player.sessionCookie, { method: 'gift', giftId: 'gift-premium' })).status, 404);
      // (Sent as the other user to stay under the per-user request limit.)
      assert.equal((await requestWithdraw(emailOnly.sessionCookie, { method: 'gift', giftId: 'gift-plain' })).status, 404);
      assert.equal((await requestWithdraw(emailOnly.sessionCookie, { method: 'cryptobot', value: 5 })).status, 409);
      assert.equal((await Transactions.getBalanceState(userId)).balance, 200);

      // Crypto Bot: paid to the Telegram account, idempotent by request id.
      const cryptoRequest = await requestWithdraw(player.sessionCookie, { method: 'cryptobot', value: 20.555 });
      assert.equal(cryptoRequest.status, 200);
      assert.equal(cryptoRequest.body.balance, 179.44);

      const cryptoApproved = await approve(cryptoRequest.body.transaction.id);
      assert.equal(cryptoApproved.status, 200);
      assert.deepEqual(cryptoCalls, [{
        method: 'transfer',
        payload: {
          user_id: 777003,
          asset: 'USDT',
          amount: '20.56',
          spend_id: `withdraw-${cryptoRequest.body.transaction.id}`,
        }
      }]);
      assert.equal(cryptoApproved.body.transaction.reason_data.payout_transfer_id, 9001);
      assert.equal(cryptoApproved.body.transaction.reason_data.payout_currency, 'USDT');

      // Gift: charged at the gift's Stars price, sent by the bot on approval.
      const giftRequest = await requestWithdraw(player.sessionCookie, { method: 'gift', giftId: 'gift-rose' });
      assert.equal(giftRequest.status, 200);
      assert.equal(giftRequest.body.transaction.amount, 1.5);
      assert.equal(giftRequest.body.balance, 177.94);
      assert.equal(botCalls.some((call) => call.method === 'sendGift'), false);

      const giftApproved = await approve(giftRequest.body.transaction.id);
      assert.equal(giftApproved.status, 200);
      assert.deepEqual(botCalls.filter((call) => call.method === 'sendGift'), [{
        method: 'sendGift',
        payload: { user_id: 777003, gift_id: 'gift-rose', pay_for_upgrade: true }
      }]);
      assert.equal(giftApproved.body.transaction.reason_data.payout_currency, 'GIFT');

      // A failed payout leaves the request pending; rejecting it refunds.
      CryptoBotPayments.callApi = async () => { throw new Error('NOT_ENOUGH_COINS'); };
      const failingRequest = await requestWithdraw(player.sessionCookie, { method: 'cryptobot', value: 10 });
      const failedApproval = await approve(failingRequest.body.transaction.id);
      assert.equal(failedApproval.status, 409);

      const rejected = await http.request('/admin/transactions/reject', {
        method: 'POST',
        cookie: admin.sessionCookie,
        json: { id: failingRequest.body.transaction.id }
      });
      assert.equal(rejected.status, 200);
      assert.equal(rejected.body.balance, 177.94);
    } finally {
      TelegramPayments.callBotApi = originalCallBotApi;
      TelegramPayments.downloadFile = originalDownloadFile;
      TelegramPayments.giftsCache = null;
      TelegramPayments.giftImages.clear();
      CryptoBotPayments.callApi = originalCryptoCallApi;
      Pricing.fetchMarketRates = originalFetchMarketRates;
      Pricing.cache = null;
      Pricing.lastFailureAt = 0;
    }
  });

  await runTest('collectible gifts from the business account stock are reserved and transferred', async () => {
    const GiftStock = require('../services/GiftStock');
    const firstPlayer = await signUpUser(uniqueEmail('stock-first'));
    const secondPlayer = await signUpUser(uniqueEmail('stock-second'));
    const admin = await signInAdmin();

    await Storage.db.user.update({ telegram_id: 777010 }, { where: { id: firstPlayer.body.id } });
    await Storage.db.user.update({ telegram_id: 777011 }, { where: { id: secondPlayer.body.id } });

    const originalCallBotApi = TelegramPayments.callBotApi.bind(TelegramPayments);
    const originalDownloadFile = TelegramPayments.downloadFile.bind(TelegramPayments);
    const botCalls = [];
    const nowSeconds = Math.floor(Date.now() / 1000);
    let accountGifts = [
      {
        type: 'unique',
        owned_gift_id: 'owned-cat',
        can_be_transferred: true,
        transfer_star_count: 25,
        next_transfer_date: nowSeconds - 60,
        gift: {
          name: 'ScaredCat-1201', base_name: 'Scared Cat', number: 1201,
          model: { name: 'Midnight', sticker: { emoji: '🐱', thumbnail: { file_id: 'thumb-cat' } } },
          symbol: { name: 'Paw' }, backdrop: { name: 'Onyx' },
        },
      },
      {
        type: 'unique',
        owned_gift_id: 'owned-hat',
        can_be_transferred: true,
        gift: { name: 'TopHat-77', base_name: 'Top Hat', number: 77, model: { name: 'Classic', sticker: {} } },
      },
      {
        // Bought a minute ago: Telegram does not allow transferring it yet.
        type: 'unique',
        owned_gift_id: 'owned-locked',
        can_be_transferred: true,
        next_transfer_date: nowSeconds + 86_400,
        gift: { name: 'Locked-5', base_name: 'Locked', number: 5, model: { name: 'New', sticker: {} } },
      },
      { type: 'regular', owned_gift_id: 'owned-regular', gift: { id: 'plain', star_count: 15 } },
    ];

    TelegramPayments.giftsCache = null;
    TelegramPayments.downloadFile = async () => ({ buffer: Buffer.from('cat-image'), contentType: 'image/webp' });
    TelegramPayments.callBotApi = async (method, payload) => {
      botCalls.push({ method, payload });

      if (method === 'getBusinessAccountGifts') {
        assert.equal(payload.business_connection_id, 'conn-1');
        return { total_count: accountGifts.length, gifts: accountGifts, next_offset: '' };
      }

      if (method === 'getAvailableGifts') {
        return { gifts: [] };
      }

      if (method === 'getFile') {
        return { file_path: 'stickers/cat.webp' };
      }

      if (method === 'transferGift') {
        return true;
      }

      throw new Error(`Unexpected bot call: ${method}`);
    };

    const adminRequest = (path, json) => http.request(path, {
      method: json ? 'POST' : 'GET',
      cookie: admin.sessionCookie,
      json
    });
    const giftOptions = async (player) => (await http.request('/transactions/withdraw/options', {
      cookie: player.sessionCookie
    })).body.methods.gift;
    const requestGift = (player, giftId) => http.request('/transactions/withdraw', {
      method: 'POST',
      cookie: player.sessionCookie,
      json: { method: 'gift', giftId }
    });

    try {
      // Without a connected business account there is nothing to sync.
      assert.equal((await adminRequest('/admin/gifts/sync', {})).status, 409);

      // The account owner connects the bot; the listener stores the connection.
      await TelegramPayments.handleUpdate({
        update_id: 1,
        business_connection: {
          id: 'conn-1',
          is_enabled: true,
          user: { id: 555, username: 'stock_account' },
          rights: { can_view_gifts_and_stars: true, can_transfer_and_upgrade_gifts: true, can_transfer_stars: true },
        }
      });

      const synced = await adminRequest('/admin/gifts/sync', {});
      assert.equal(synced.status, 200);
      assert.equal(synced.body.onAccount, 3);
      assert.equal(synced.body.added, 3);

      const overview = await adminRequest('/admin/gifts');
      assert.equal(overview.body.connection.connected, true);
      const byName = Object.fromEntries(overview.body.gifts.map((gift) => [gift.name, gift]));
      assert.equal(byName['ScaredCat-1201'].link, 'https://t.me/nft/ScaredCat-1201');

      // Nothing is offered until an admin sets a price.
      assert.deepEqual((await giftOptions(firstPlayer)).gifts, []);

      assert.equal((await adminRequest('/admin/gifts/price', { id: byName['ScaredCat-1201'].id, price: 40 })).status, 200);
      assert.equal((await adminRequest('/admin/gifts/price', { id: byName['TopHat-77'].id, price: 500 })).status, 200);
      assert.equal((await adminRequest('/admin/gifts/price', { id: byName['Locked-5'].id, price: 10 })).status, 200);

      const catId = `stock-${byName['ScaredCat-1201'].id}`;
      const hatId = `stock-${byName['TopHat-77'].id}`;
      const offered = await giftOptions(firstPlayer);

      // Priced and transferable gifts only; the still-locked one is hidden.
      assert.equal(offered.available, true);
      assert.deepEqual(offered.gifts, [
        { id: catId, name: 'Scared Cat #1201', model: 'Midnight', emoji: '🐱', image: `media/gifts/${catId}`, price: 40 },
        { id: hatId, name: 'Top Hat #77', model: 'Classic', emoji: '🎁', image: null, price: 500 },
      ]);

      const picture = await http.request(`/media/gifts/${catId}`);
      assert.equal(picture.status, 200);
      assert.equal(picture.body, 'cat-image');

      // The player takes the cat: balance is debited and the gift is reserved.
      const catRequest = await requestGift(firstPlayer, catId);
      assert.equal(catRequest.status, 200);
      assert.equal(catRequest.body.transaction.amount, 40);
      assert.equal(catRequest.body.balance, 60);

      // Nobody else can take it, and an unaffordable gift is refused.
      assert.equal((await requestGift(secondPlayer, catId)).status, 409);
      assert.equal((await requestGift(secondPlayer, hatId)).status, 409);
      assert.equal((await Transactions.getBalanceState(secondPlayer.body.id)).balance, 100);
      assert.equal((await giftOptions(secondPlayer)).gifts.some((gift) => gift.id === catId), false);

      // Rejecting the request refunds the player and puts the gift back.
      const rejected = await adminRequest('/admin/transactions/reject', { id: catRequest.body.transaction.id });
      assert.equal(rejected.status, 200);
      assert.equal(rejected.body.balance, 100);
      assert.equal((await giftOptions(secondPlayer)).gifts.some((gift) => gift.id === catId), true);

      // The second player takes it; approval transfers it from the account.
      const secondRequest = await requestGift(secondPlayer, catId);
      assert.equal(secondRequest.status, 200);

      const approved = await adminRequest('/admin/transactions/execute', { id: secondRequest.body.transaction.id });
      assert.equal(approved.status, 200);
      assert.deepEqual(botCalls.filter((call) => call.method === 'transferGift'), [{
        method: 'transferGift',
        payload: {
          business_connection_id: 'conn-1',
          owned_gift_id: 'owned-cat',
          new_owner_chat_id: 777011,
          star_count: 25,
        }
      }]);
      assert.equal(approved.body.transaction.reason_data.payout_gift_name, 'ScaredCat-1201');

      // After the transfer the gift is off the account: a sync keeps it as
      // sent, and a gift sold by hand disappears from the offer.
      accountGifts = accountGifts.filter((gift) => !['owned-cat', 'owned-hat'].includes(gift.owned_gift_id));
      const resynced = await adminRequest('/admin/gifts/sync', {});
      assert.equal(resynced.body.gone, 1);
      const statuses = Object.fromEntries(resynced.body.gifts.map((gift) => [gift.name, gift.status]));
      assert.equal(statuses['ScaredCat-1201'], 'sent');
      assert.equal(statuses['TopHat-77'], 'gone');
      assert.deepEqual((await giftOptions(firstPlayer)).gifts, []);

      // Regular players cannot reach the stock admin API.
      assert.equal((await http.request('/admin/gifts', { cookie: firstPlayer.sessionCookie })).status, 403);
    } finally {
      TelegramPayments.callBotApi = originalCallBotApi;
      TelegramPayments.downloadFile = originalDownloadFile;
      TelegramPayments.giftsCache = null;
      await Storage.db.appState.destroy({ where: { key: 'telegram.business_connection' } });
      GiftStock.lastSyncAt = 0;
    }
  });

  await runTest('stock gifts are priced from the market floor unless priced manually', async () => {
    const GiftStock = require('../services/GiftStock');
    const GiftPrices = require('../services/GiftPrices');
    const Config = require('../services/Config');
    const StockGift = Storage.db.stockGift;
    const player = await signUpUser(uniqueEmail('market-price'));
    const admin = await signInAdmin();

    await Storage.db.user.update({ telegram_id: 777020 }, { where: { id: player.body.id } });
    await Transactions.increase(player.body.id, 1900, 'win', {}, true);

    const originalApiKey = Config.data.giftPrices.apiKey;
    const originalFetchPriceList = GiftPrices.fetchPriceList.bind(GiftPrices);
    const originalFetchMarketRates = Pricing.fetchMarketRates.bind(Pricing);
    const rows = [];
    const makeRow = async (ownedGiftId, baseName, model) => {
      const row = await StockGift.create({
        owned_gift_id: ownedGiftId,
        name: `${baseName.replace(/[^A-Za-z]/g, '')}-1`,
        base_name: baseName,
        number: 1,
        details: { model },
        status: 'available',
        can_be_transferred: true,
      });
      rows.push(row);
      return row;
    };

    try {
      const cat = await makeRow('market-cat', 'Scared Cat', 'Purrlion');
      const cap = await makeRow('market-cap', 'Durov’s Cap', 'Corkwood');
      const unknown = await makeRow('market-unknown', 'Not On Market', 'X');

      // Without an API key nothing is priced and the refresh says so.
      Config.data.giftPrices.apiKey = '';
      assert.equal((await http.request('/admin/gifts/prices/refresh', {
        method: 'POST', cookie: admin.sessionCookie, json: {}
      })).status, 409);

      Config.data.giftPrices.apiKey = 'test-key';
      GiftPrices.cache = null;
      GiftPrices.fetchPriceList = async () => ({
        collection_floors: {
          'Scared Cat': { portals: 10, tonnel: 9.5, mrkt: null, getgems: 12 },
          // Apostrophes and spaces differ from Telegram's name on purpose.
          "Durov's Cap": { portals: 400, tonnel: null, mrkt: 390, getgems: null },
        },
        models_prices: {
          'Scared Cat': { models: { Purrlion: { portals: 20, tonnel: 18, mrkt: null, getgems: null } } },
        },
      });
      Pricing.cache = null;
      Pricing.lastFailureAt = 0;
      Pricing.fetchMarketRates = async () => ({
        updatedAt: new Date().toISOString(),
        assets: { TON: { usd: 4 }, USDT: { usd: 1 }, TRX: { usd: 0.25 } }
      });

      const refreshed = await http.request('/admin/gifts/prices/refresh', {
        method: 'POST', cookie: admin.sessionCookie, json: {}
      });
      assert.equal(refreshed.status, 200);

      const byId = Object.fromEntries(refreshed.body.gifts.map((gift) => [gift.id, gift]));
      // Model floor 18 TON (lowest market) * $4 * 1.10 markup = 79.20.
      assert.equal(byId[cat.id].market_price_ton, 18);
      assert.equal(byId[cat.id].market_price_basis, 'model');
      assert.equal(byId[cat.id].effective_price, 79.2);
      // No model price: collection floor 390 TON * $4 * 1.10 = 1716.
      assert.equal(byId[cap.id].market_price_basis, 'collection');
      assert.equal(byId[cap.id].effective_price, 1716);
      assert.equal(byId[unknown.id].effective_price, null);

      const offered = (await http.request('/transactions/withdraw/options', {
        cookie: player.sessionCookie
      })).body.methods.gift.gifts;
      const offeredPrice = (row) => offered.find((gift) => gift.id === `stock-${row.id}`)?.price ?? null;
      assert.equal(offeredPrice(cat), 79.2);
      assert.equal(offeredPrice(cap), 1716);
      assert.equal(offeredPrice(unknown), null);

      // A manual price wins over the market one.
      await http.request('/admin/gifts/price', {
        method: 'POST', cookie: admin.sessionCookie, json: { id: cat.id, price: 50 }
      });

      const request = await http.request('/transactions/withdraw', {
        method: 'POST',
        cookie: player.sessionCookie,
        json: { method: 'gift', giftId: `stock-${cap.id}` }
      });
      // The request is charged the market price at the moment it is made.
      assert.equal(request.status, 200);
      assert.equal(request.body.transaction.amount, 1716);
      assert.equal(request.body.transaction.reason_data.gift_price_source, 'market');
      assert.equal(request.body.transaction.reason_data.gift_market_price_ton, 390);

      const catPrice = (await http.request('/transactions/withdraw/options', {
        cookie: player.sessionCookie
      })).body.methods.gift.gifts.find((gift) => gift.id === `stock-${cat.id}`).price;
      assert.equal(catPrice, 50);

      // A market price that has aged out is no longer used.
      await StockGift.update({ market_price: 5, market_price_at: new Date(Date.now() - 2 * 60 * 60_000) }, { where: { id: unknown.id } });
      GiftStock.lastPricesAt = Date.now();
      const afterAging = (await http.request('/transactions/withdraw/options', {
        cookie: player.sessionCookie
      })).body.methods.gift.gifts;
      assert.equal(afterAging.some((gift) => gift.id === `stock-${unknown.id}`), false);
    } finally {
      Config.data.giftPrices.apiKey = originalApiKey;
      GiftPrices.fetchPriceList = originalFetchPriceList;
      GiftPrices.cache = null;
      Pricing.fetchMarketRates = originalFetchMarketRates;
      Pricing.cache = null;
      Pricing.lastFailureAt = 0;
      GiftStock.lastPricesAt = 0;
      await StockGift.destroy({ where: { id: rows.map((row) => row.id) } });
    }
  });

  await runTest('Telegram subscription task pays only verified subscribers, once', async () => {
    const subscriber = await signUpUser(uniqueEmail('task-subscriber'));
    const outsider = await signUpUser(uniqueEmail('task-outsider'));
    const emailOnly = await signUpUser(uniqueEmail('task-email-only'));

    await Storage.db.user.update({ telegram_id: 777030 }, { where: { id: subscriber.body.id } });
    await Storage.db.user.update({ telegram_id: 777031 }, { where: { id: outsider.body.id } });

    const task = await Storage.db.task.create({
      name: 'Subscribe test', link: 'https://t.me/test_channel', reward: 0.25, type: 'telegram'
    });

    const originalCallBotApi = TelegramPayments.callBotApi.bind(TelegramPayments);
    const memberCalls = [];
    let botIsAdmin = true;

    TelegramPayments.callBotApi = async (method, payload) => {
      assert.equal(method, 'getChatMember');
      memberCalls.push(payload);

      if (!botIsAdmin) {
        const error = new Error('Bad Request: member list is inaccessible');
        error.response = { description: 'Bad Request: member list is inaccessible' };
        throw error;
      }

      return { status: payload.user_id === 777030 ? 'member' : 'left' };
    };

    const claim = (player) => http.request('/tasks/complete', {
      method: 'POST',
      cookie: player.sessionCookie,
      json: { task_id: task.id }
    });
    const codeOf = (response) => response.body.details?.find((detail) => detail.path === 'code')?.message;

    try {
      assert.equal(require('../controllers/Tasks').channelFromLink('https://t.me/test_channel'), '@test_channel');
      assert.equal(require('../controllers/Tasks').channelFromLink('https://t.me/+AbCdEf123'), null);

      // Not subscribed: no reward.
      const outsiderClaim = await claim(outsider);
      assert.equal(outsiderClaim.status, 409);
      assert.equal(codeOf(outsiderClaim), 'not_subscribed');
      assert.equal((await Transactions.getBalanceState(outsider.body.id)).balance, 100);

      // No Telegram account: cannot be checked.
      const emailClaim = await claim(emailOnly);
      assert.equal(emailClaim.status, 409);
      assert.equal(codeOf(emailClaim), 'telegram_required');

      // Bot cannot see the members: no reward, the player can retry later.
      botIsAdmin = false;
      const unverifiable = await claim(subscriber);
      assert.equal(unverifiable.status, 503);
      assert.equal(codeOf(unverifiable), 'verification_unavailable');
      assert.equal((await Transactions.getBalanceState(subscriber.body.id)).balance, 100);
      botIsAdmin = true;

      // Subscribed: paid once, even if the claim is sent several times at once.
      const claims = await Promise.all([claim(subscriber), claim(subscriber), claim(subscriber)]);
      assert.equal(claims.filter((response) => response.status === 200).length, 1);
      assert.equal(claims.filter((response) => codeOf(response) === 'already_completed').length, 2);
      assert.equal((await Transactions.getBalanceState(subscriber.body.id)).balance, 100.25);
      assert.deepEqual(memberCalls.at(-1), { chat_id: '@test_channel', user_id: 777030 });
    } finally {
      TelegramPayments.callBotApi = originalCallBotApi;
      await Storage.db.completedTask.destroy({ where: { task_id: task.id } });
      await task.destroy();
    }
  });

  await runTest('bot messages task pays once the bot may write to the player', async () => {
    const allowed = await signUpUser(uniqueEmail('task-bot-allowed'));
    const silent = await signUpUser(uniqueEmail('task-bot-silent'));
    const emailOnly = await signUpUser(uniqueEmail('task-bot-email'));

    await Storage.db.user.update({ telegram_id: 777040, bot_blocked_at: new Date() }, { where: { id: allowed.body.id } });
    await Storage.db.user.update({ telegram_id: 777041 }, { where: { id: silent.body.id } });

    const task = await Storage.db.task.create({
      name: 'Bot messages test', link: '', reward: 0.25, type: 'bot_messages'
    });

    const originalCallBotApi = TelegramPayments.callBotApi.bind(TelegramPayments);
    const calls = [];
    let telegramDown = false;

    TelegramPayments.callBotApi = async (method, payload) => {
      assert.equal(method, 'sendChatAction');
      calls.push(payload);

      if (telegramDown) throw new Error('Bad Gateway');
      if (payload.chat_id !== 777040) {
        const error = new Error("Forbidden: bot can't initiate conversation with a user");
        error.response = { description: "Forbidden: bot can't initiate conversation with a user" };
        throw error;
      }

      return true;
    };

    const claim = (player) => http.request('/tasks/complete', {
      method: 'POST',
      cookie: player.sessionCookie,
      json: { task_id: task.id }
    });
    const codeOf = (response) => response.body.details?.find((detail) => detail.path === 'code')?.message;

    try {
      // The bot may not write: no reward.
      const silentClaim = await claim(silent);
      assert.equal(silentClaim.status, 409);
      assert.equal(codeOf(silentClaim), 'bot_not_allowed');
      assert.equal((await Transactions.getBalanceState(silent.body.id)).balance, 100);

      // No Telegram account: cannot be checked.
      const emailClaim = await claim(emailOnly);
      assert.equal(emailClaim.status, 409);
      assert.equal(codeOf(emailClaim), 'telegram_required');

      // Telegram does not answer: no reward, the player can retry later.
      telegramDown = true;
      const unverifiable = await claim(allowed);
      assert.equal(unverifiable.status, 503);
      assert.equal(codeOf(unverifiable), 'verification_unavailable');
      telegramDown = false;

      // Allowed: paid once, and the bot's reminders are on again.
      const claims = await Promise.all([claim(allowed), claim(allowed), claim(allowed)]);
      assert.equal(claims.filter((response) => response.status === 200).length, 1);
      assert.equal(claims.filter((response) => codeOf(response) === 'already_completed').length, 2);
      assert.equal((await Transactions.getBalanceState(allowed.body.id)).balance, 100.25);
      assert.deepEqual(calls.at(-1), { chat_id: 777040, action: 'typing' });
      assert.equal((await Storage.db.user.findByPk(allowed.body.id)).bot_blocked_at, null);
    } finally {
      TelegramPayments.callBotApi = originalCallBotApi;
      await Storage.db.completedTask.destroy({ where: { task_id: task.id } });
      await task.destroy();
    }
  });

  await runTest('first deposit bonus: once, capped, wagered by bets that carry risk, taken back with a refund', async () => {
    const Config = require('../services/Config');
    const previous = { ...Config.data.firstDepositBonus };
    Object.assign(Config.data.firstDepositBonus, { enabled: true, percent: 100, max: 10, wagerMultiplier: 5 });
    Config.data.wagering.minCashoutMultiplier = 1.5;

    const stateOf = async (id) => {
      const user = await Storage.db.user.findByPk(id);
      return { balance: Number(user.balance), wager: Number(user.wager_remaining) };
    };
    const bonusesOf = (id) => Storage.db.transaction.findAll({ where: { user_id: id, reason: 'bonus' } });
    // The players of the tests start with a sign-up balance.
    const start = 100;

    try {
      const small = await signUpUser(uniqueEmail('bonus-small'));
      const big = await signUpUser(uniqueEmail('bonus-big'));
      const waiting = await signUpUser(uniqueEmail('bonus-waiting'));
      const gifted = await signUpUser(uniqueEmail('bonus-gifted'));
      const stars = await signUpUser(uniqueEmail('bonus-stars'));

      // The offer, as the deposit form asks for it.
      const offer = await http.request('/transactions/quote?balanceAmount=5', { cookie: small.sessionCookie });
      assert.equal(offer.status, 200);
      assert.deepEqual(offer.body.first_deposit_bonus, {
        available: true, percent: 100, max: 10, wager_multiplier: 5, min_cashout_multiplier: 1.5, amount: 5,
      });
      const capped = await http.request('/transactions/quote?balanceAmount=50', { cookie: small.sessionCookie });
      assert.equal(capped.body.first_deposit_bonus.amount, 10);

      // A first deposit of 5 brings 5 on top, to be bet five times over.
      const first = await Transactions.increase(small.body.id, 5, 'deposit_cryptobot', {}, true);
      assert.equal(first.balance, start + 10, 'the balance returned includes the bonus');
      assert.deepEqual(await stateOf(small.body.id), { balance: start + 10, wager: 25 });
      const [bonus] = await bonusesOf(small.body.id);
      assert.equal(Number(bonus.amount), 5);
      assert.equal(bonus.reason_data.kind, 'first_deposit');
      assert.equal(bonus.reason_data.deposit_id, first.transaction.id);

      // The second deposit brings nothing, and the offer is gone.
      await Transactions.increase(small.body.id, 20, 'deposit', {}, true);
      assert.deepEqual(await stateOf(small.body.id), { balance: start + 30, wager: 25 });
      assert.equal((await bonusesOf(small.body.id)).length, 1);
      const gone = await http.request('/transactions/quote?balanceAmount=5', { cookie: small.sessionCookie });
      assert.equal(gone.body.first_deposit_bonus.available, false);
      assert.equal(gone.body.first_deposit_bonus.amount, 0);

      // The bonus cannot leave before it is bet: the withdrawal form is told
      // how much is still to be bet (the refusal itself is checked with the
      // gift deposits, which use the same number).
      const options = await http.request('/transactions/withdraw/options', { cookie: small.sessionCookie });
      assert.equal(options.body.wager_remaining, 25);

      // A large deposit: the bonus stops at the cap.
      await Transactions.increase(big.body.id, 50, 'deposit_chain', {}, true);
      assert.deepEqual(await stateOf(big.body.id), { balance: start + 60, wager: 50 });

      // A deposit that waits for its payment brings the bonus when it comes in,
      // not when it is asked for.
      const pending = await Transactions.increase(waiting.body.id, 4, 'deposit_cryptobot', { status: 'pending' }, false);
      assert.deepEqual(await stateOf(waiting.body.id), { balance: start, wager: 0 });
      await Transactions.applyPendingDepositById(pending.transaction.id);
      assert.deepEqual(await stateOf(waiting.body.id), { balance: start + 8, wager: 20 });
      // Applied twice: nothing more.
      await Transactions.applyPendingDepositById(pending.transaction.id);
      assert.deepEqual(await stateOf(waiting.body.id), { balance: start + 8, wager: 20 });

      // A deposit by gift brings no bonus (it has its own wagering) and does
      // not use up the first money deposit.
      await Transactions.increase(gifted.body.id, 30, 'deposit_gift', {}, true);
      assert.equal((await bonusesOf(gifted.body.id)).length, 0);
      const giftWager = (await stateOf(gifted.body.id)).wager;
      await Transactions.increase(gifted.body.id, 3, 'deposit_wallet', {}, true);
      assert.deepEqual(await stateOf(gifted.body.id), { balance: start + 36, wager: giftWager + 15 });

      // Wagering. A lost bet counts.
      const bet = (play, amount) => Transactions.applyReferencedEntry({
        userId: small.body.id, amount, type: 'decrease', reason: 'purchase', reference: `crash:bet:${play}`, requireFunds: true,
      });
      const win = (play, amount) => Transactions.applyReferencedEntry({
        userId: small.body.id, amount, type: 'increase', reason: 'win', reference: `crash:win:${play}`,
      });
      await bet('bonus-lost', 5);
      assert.equal((await stateOf(small.body.id)).wager, 20);

      // Cashed out at 2x: counts. At exactly 1.5x: counts.
      await bet('bonus-2x', 4);
      await win('bonus-2x', 8);
      assert.equal((await stateOf(small.body.id)).wager, 16);
      await bet('bonus-edge', 0.1);
      await win('bonus-edge', 0.15);
      assert.equal((await stateOf(small.body.id)).wager, 15.9);

      // Cashed out at 1.2x: next to no risk, so it does not count - and the
      // win reported twice gives it back once.
      await bet('bonus-safe', 10);
      assert.equal((await stateOf(small.body.id)).wager, 5.9);
      await win('bonus-safe', 12);
      await win('bonus-safe', 12);
      assert.equal((await stateOf(small.body.id)).wager, 15.9);

      // A bet the game returns (a cancelled round) does not count either.
      await bet('bonus-void', 3);
      assert.equal((await stateOf(small.body.id)).wager, 12.9);
      await Transactions.applyReferencedEntry({
        userId: small.body.id, amount: 3, type: 'increase', reason: 'return',
        reference: 'crash:refund:bonus-void', reverses: 'crash:bet:bonus-void',
      });
      assert.equal((await stateOf(small.body.id)).wager, 15.9);

      // A bet larger than what is left covers only what is left; cashed out
      // low, it gives back that much and no more.
      await bet('bonus-over', 15.9);
      await bet('bonus-over-2', 6);
      assert.equal((await stateOf(small.body.id)).wager, 0);
      await win('bonus-over-2', 6.6);
      assert.equal((await stateOf(small.body.id)).wager, 0, 'that bet had covered nothing');
      await win('bonus-over', 16);
      assert.equal((await stateOf(small.body.id)).wager, 15.9);

      // A Stars deposit that is refunded takes its bonus along.
      const starsDeposit = await Transactions.increase(stars.body.id, 6, 'deposit', { telegram_payment_charge_id: 'bonus-charge-1' }, true);
      assert.deepEqual(await stateOf(stars.body.id), { balance: start + 12, wager: 30 });
      const refund = await Transactions.applyStarsRefund({ chargeId: 'bonus-charge-1', stars: 400 });
      assert.equal(refund.status, 'applied');
      assert.equal(refund.balance, start);
      assert.deepEqual(await stateOf(stars.body.id), { balance: start, wager: 0 });
      assert.ok((await bonusesOf(stars.body.id))[0].reason_data.revoked_at);
      assert.equal((await Transactions.applyStarsRefund({ chargeId: 'bonus-charge-1', stars: 400 })).status, 'duplicate');
      assert.deepEqual(await stateOf(stars.body.id), { balance: start, wager: 0 });
      assert.ok(starsDeposit.transaction.id);

      // Switched off: a first deposit brings nothing.
      Config.data.firstDepositBonus.enabled = false;
      const off = await signUpUser(uniqueEmail('bonus-off'));
      await Transactions.increase(off.body.id, 5, 'deposit_cryptobot', {}, true);
      assert.deepEqual(await stateOf(off.body.id), { balance: start + 5, wager: 0 });
      const offOffer = await http.request('/transactions/quote?balanceAmount=5', { cookie: off.sessionCookie });
      assert.equal(offOffer.body.first_deposit_bonus.available, false);
    } finally {
      Object.assign(Config.data.firstDepositBonus, previous);
    }
  });

  await runTest('box of the day: one a day, the prize is credited and has to be bet, only where the bot may write', async () => {
    const Config = require('../services/Config');
    const DailyBox = require('../controllers/DailyBox');
    const previous = { ...Config.data.dailyBox };
    Object.assign(Config.data.dailyBox, { enabled: true, requireBotAccess: false, wagerMultiplier: 10, utcOffsetHours: 3 });
    const originalCallBotApi = TelegramPayments.callBotApi.bind(TelegramPayments);
    const boxCode = (response) => (response.body?.details || []).find((detail) => detail.path === 'code')?.message;
    const stateOf = async (id) => {
      const user = await Storage.db.user.findByPk(id);
      return { balance: Number(user.balance), wager: Number(user.wager_remaining) };
    };
    const cents = (value) => Math.round(value * 100) / 100;
    const open = (cookie) => http.request('/promo/daily-box/open', { method: 'POST', cookie });

    try {
      // The day changes at midnight in Moscow (UTC+3).
      assert.equal(DailyBox.dayOf(new Date('2026-12-02T20:59:59Z')), '2026-12-02');
      assert.equal(DailyBox.dayOf(new Date('2026-12-02T21:00:00Z')), '2026-12-03');
      assert.equal(DailyBox.nextDayAt(new Date('2026-12-02T12:00:00Z')).toISOString(), '2026-12-02T21:00:00.000Z');
      // Every weight is reachable, from the first to the last.
      const total = DailyBox.PRIZES.reduce((sum, prize) => sum + prize.weight, 0);
      assert.equal(total, 10000);
      assert.equal(DailyBox.pick(DailyBox.PRIZES, 0).value, 0.05);
      assert.equal(DailyBox.pick(DailyBox.PRIZES, total - 1).value, 5);

      const player = await signUpUser(uniqueEmail('box'));
      const start = (await stateOf(player.body.id)).balance;

      const before = await http.request('/promo/daily-box', { cookie: player.sessionCookie });
      assert.equal(before.status, 200);
      assert.equal(before.body.available, true);
      assert.equal(before.body.last, null);
      assert.ok(Math.abs(before.body.prizes.reduce((sum, prize) => sum + prize.chance, 0) - 100) < 0.01);

      const opened = await open(player.sessionCookie);
      assert.equal(opened.status, 200);
      assert.equal(opened.body.prize.type, 'money');
      assert.ok(opened.body.prize.value > 0);
      assert.equal(opened.body.available, false);
      assert.deepEqual(opened.body.last.value, opened.body.prize.value);
      assert.deepEqual(await stateOf(player.body.id), {
        balance: cents(start + opened.body.prize.value),
        wager: cents(opened.body.prize.value * 10),
      });

      // Today's is taken; tomorrow's is not.
      const again = await open(player.sessionCookie);
      assert.equal(again.status, 409);
      assert.equal(boxCode(again), 'already_opened');
      const tomorrow = new Date(Date.now() + 24 * 3600_000);
      const big = await DailyBox.open(player.body.id, { now: tomorrow, random: total - 1 });
      assert.equal(big.prize.value, 5);
      assert.deepEqual(await stateOf(player.body.id), {
        balance: cents(start + opened.body.prize.value + 5),
        wager: cents(opened.body.prize.value * 10 + 50),
      });
      await assert.rejects(() => DailyBox.open(player.body.id, { now: tomorrow }), /already opened/);

      // A box prize is not a deposit: the first deposit bonus is still ahead.
      assert.equal(await Transactions.hasFirstDepositBehind(player.body.id), false);

      // Two requests at once: one box.
      const twin = await signUpUser(uniqueEmail('box-twin'));
      const both = await Promise.all([open(twin.sessionCookie), open(twin.sessionCookie)]);
      assert.deepEqual(both.map((response) => response.status).sort(), [200, 409]);
      assert.equal(await Storage.db.dailyBox.count({ where: { user_id: twin.body.id } }), 1);

      // Only where the bot may write, when that is asked for.
      Config.data.dailyBox.requireBotAccess = true;
      const stranger = await signUpUser(uniqueEmail('box-stranger'));
      await Storage.db.user.update({ telegram_id: String(900000000 + Math.floor(Math.random() * 1e6)) }, { where: { id: stranger.body.id } });
      TelegramPayments.callBotApi = async () => {
        throw Object.assign(new Error('Forbidden'), { description: "Forbidden: bot can't initiate conversation with a user" });
      };
      const refused = await open(stranger.sessionCookie);
      assert.equal(refused.status, 409);
      assert.equal(boxCode(refused), 'bot_not_allowed');
      assert.equal(await Storage.db.dailyBox.count({ where: { user_id: stranger.body.id } }), 0);
      TelegramPayments.callBotApi = async () => ({ ok: true });
      assert.equal((await open(stranger.sessionCookie)).status, 200);

      // The bot's reminder: once a day, from the hour, to those who opened a
      // box lately and not today's.
      const Notifier = require('../services/Notifier');
      Config.data.dailyBox.remindHourUtc = 12;
      const noon = new Date('2030-03-10T12:30:00Z');
      const regular = await signUpUser(uniqueEmail('box-regular'));
      const fresh = await signUpUser(uniqueEmail('box-fresh'));
      const gone = await signUpUser(uniqueEmail('box-gone'));
      for (const one of [regular, fresh, gone]) {
        await Storage.db.user.update({ telegram_id: String(910000000 + one.body.id) }, { where: { id: one.body.id } });
      }
      await DailyBox.open(regular.body.id, { now: new Date('2030-03-09T10:00:00Z') });
      await DailyBox.open(fresh.body.id, { now: new Date('2030-03-10T05:00:00Z') });
      await DailyBox.open(gone.body.id, { now: new Date('2030-03-01T10:00:00Z') });
      const remindedOn = async (id) => (await Storage.db.user.findByPk(id)).box_reminded_on;

      assert.equal(await Notifier.remindDailyBox(new Date('2030-03-10T11:59:00Z')), 0, 'not before 15:00 in Moscow');
      assert.equal(await remindedOn(regular.body.id), null);
      assert.ok(await Notifier.remindDailyBox(noon) >= 1);
      assert.equal(await remindedOn(regular.body.id), '2030-03-10', 'opened yesterday, not today');
      assert.equal(await remindedOn(fresh.body.id), null, 'opened today already');
      assert.equal(await remindedOn(gone.body.id), null, 'stopped opening long ago');
      assert.equal(await Notifier.remindDailyBox(new Date('2030-03-10T14:30:00Z')), 0, 'once a day');
      // The next day: again, unless today's is opened.
      assert.ok(await Notifier.remindDailyBox(new Date('2030-03-11T12:30:00Z')) >= 1);
      assert.equal(await remindedOn(regular.body.id), '2030-03-11');

      // Off: nothing to open.
      Config.data.dailyBox.enabled = false;
      const off = await signUpUser(uniqueEmail('box-off'));
      const offState = await http.request('/promo/daily-box', { cookie: off.sessionCookie });
      assert.equal(offState.body.enabled, false);
      assert.equal(offState.body.available, false);
      assert.equal(boxCode(await open(off.sessionCookie)), 'box_disabled');
    } finally {
      TelegramPayments.callBotApi = originalCallBotApi;
      Object.assign(Config.data.dailyBox, previous);
    }
  });

  await runTest('weekly draw: tickets for friends who deposited and bet, roll-over, prize request', async () => {
    const Raffle = require('../services/Raffle');
    const GiftMarketService = require('../services/GiftMarket');
    const startedAt = new Date(Date.now() - 1000);
    let telegramId = 778000;
    const withTelegram = async (player) => {
      telegramId += 1;
      await Storage.db.user.update({ telegram_id: telegramId }, { where: { id: player.body.id } });
      return player;
    };
    const invite = async (inviter, prefix) => withTelegram(
      await signUpUser(uniqueEmail(prefix), { referrerId: String(inviter.body.id) })
    );
    const deposit = (player, amount) => Transactions.increase(player.body.id, amount, 'deposit', {}, true);
    const bet = (player, amount) => Transactions.decrease(player.body.id, amount, 'purchase', {}, true);

    const inviter = await withTelegram(await signUpUser(uniqueEmail('raffle-inviter')));
    const raffle = await Storage.db.raffle.create({
      draw_at: new Date(Date.now() + 3600_000),
      tickets_from: startedAt,
      prize_gift_id: 'market-1',
      min_tickets: 3,
      friend_min_wager: 10,
    });
    const originalQuote = GiftMarketService.quoteWithdrawal;
    const created = [raffle.id];

    try {
      // Counts: deposited and bet 10 (in two bets).
      const counted = await invite(inviter, 'raffle-ok');
      await deposit(counted, 20);
      await bet(counted, 6);
      await bet(counted, 4);
      // Do not count: bet 5; bet 10 without a deposit (sign-up bonus only);
      // bet 10 of which 1 came back; no Telegram account.
      const small = await invite(inviter, 'raffle-small');
      await deposit(small, 20);
      await bet(small, 5);
      const noDeposit = await invite(inviter, 'raffle-nodeposit');
      await bet(noDeposit, 10);
      const refunded = await invite(inviter, 'raffle-refund');
      await deposit(refunded, 20);
      await bet(refunded, 10);
      await Transactions.increase(refunded.body.id, 1, 'return', {}, true);
      const noTelegram = await signUpUser(uniqueEmail('raffle-notg'), { referrerId: String(inviter.body.id) });
      await deposit(noTelegram, 20);
      await bet(noTelegram, 10);

      const overview = await http.request('/promo/raffle', { cookie: inviter.sessionCookie });
      assert.equal(overview.status, 200);
      assert.equal(overview.body.my_tickets, 1);
      assert.equal(overview.body.total_tickets, 1);
      assert.equal(overview.body.my_pending_friends, 4);
      assert.equal(overview.body.min_tickets, 3);
      assert.equal(overview.body.friend_min_wager, 10);

      // One ticket of three needed: no draw, the round moves on.
      await raffle.update({ draw_at: new Date() });
      await Raffle.draw(raffle.id);
      await raffle.reload();
      assert.equal(raffle.status, 'rolled_over');
      assert.equal(raffle.total_tickets, 1);
      const next = await Raffle.current();
      created.push(next.id);
      assert.equal(next.status, 'open');
      assert.equal(next.min_tickets, 20);
      await next.update({ min_tickets: 3 });
      assert.equal(new Date(next.tickets_from).getTime(), startedAt.getTime());
      assert.ok(new Date(next.draw_at) > new Date());

      // Two more tickets from another inviter: the draw takes place.
      const second = await withTelegram(await signUpUser(uniqueEmail('raffle-inviter2')));
      for (const prefix of ['raffle-b1', 'raffle-b2']) {
        const friend = await invite(second, prefix);
        await deposit(friend, 15);
        await bet(friend, 12);
      }

      GiftMarketService.quoteWithdrawal = async (giftId) => ({
        giftId: '1', title: 'Test Prize', model: null, modelDocumentId: null,
        floorStars: 1000, maxStars: 1050, price: 16.5, requested: giftId,
      });
      const balancesBefore = {
        [inviter.body.id]: (await Transactions.getBalanceState(inviter.body.id)).balance,
        [second.body.id]: (await Transactions.getBalanceState(second.body.id)).balance,
      };

      await next.update({ draw_at: new Date() });
      await Raffle.draw(next.id);
      await next.reload();
      assert.equal(next.status, 'drawn', JSON.stringify({ status: next.status, total: next.total_tickets }));
      assert.equal(next.total_tickets, 3);
      assert.ok([inviter.body.id, second.body.id].includes(next.winner_user_id));
      assert.equal(next.winner_tickets, next.winner_user_id === inviter.body.id ? 1 : 2);

      // The prize waits for a moderator as a gift withdrawal; the winner's
      // balance does not change, and a rejection returns nothing.
      const request = await Storage.db.transaction.findByPk(next.prize_request_id);
      assert.equal(request.reason, 'withdraw');
      assert.equal(request.amount, 16.5);
      assert.equal(request.reason_data.prize, true);
      assert.equal(request.reason_data.raffle_id, next.id);
      assert.equal(request.reason_data.gift_source, 'market');
      assert.equal((await Transactions.getBalanceState(next.winner_user_id)).balance, balancesBefore[next.winner_user_id]);

      const rejected = await Transactions.reject(request.id, 1);
      assert.equal(rejected.refund, null);
      assert.equal((await Transactions.getBalanceState(next.winner_user_id)).balance, balancesBefore[next.winner_user_id]);

      // Drawing again changes nothing; the next round starts from this draw.
      await Raffle.draw(next.id);
      const third = await Raffle.current();
      created.push(third.id);
      assert.equal(new Date(third.tickets_from).getTime(), new Date(next.draw_at).getTime());

      assert.equal(Raffle.maskName('Kirill'), 'Ki***');
      assert.equal(
        Raffle.nextDrawAt(new Date('2026-11-26T12:00:00Z'), 0, 17).toISOString(),
        '2026-11-29T17:00:00.000Z'
      );
      assert.equal(
        Raffle.nextDrawAt(new Date('2026-11-29T17:00:00Z'), 0, 17).toISOString(),
        '2026-12-06T17:00:00.000Z'
      );
    } finally {
      GiftMarketService.quoteWithdrawal = originalQuote;
      await Storage.db.raffle.destroy({ where: { id: created } });
    }
  });

  await runTest('bot messages: tickets, reminder, results, prize rejection, language, blocked bot, idle balance', async () => {
    const Raffle = require('../services/Raffle');
    const Notifier = require('../services/Notifier');
    const GiftMarketService = require('../services/GiftMarket');
    // Now: players of earlier tests must not bring tickets here.
    const startedAt = new Date();
    let telegramId = 779000;
    const withTelegram = async (player) => {
      telegramId += 1;
      await Storage.db.user.update({ telegram_id: telegramId }, { where: { id: player.body.id } });
      return { ...player, telegramId };
    };
    const sent = [];
    const blocked = new Set();
    const originalCallBotApi = TelegramPayments.callBotApi.bind(TelegramPayments);
    const originalQuote = GiftMarketService.quoteWithdrawal;
    const created = [];
    const settle = async () => {
      await new Promise((resolve) => setTimeout(resolve, 150));
      await Notifier.drain();
    };
    const textsFor = (player) => sent.filter((message) => message.chat_id === player.telegramId).map((message) => message.text);

    TelegramPayments.callBotApi = async (method, payload) => {
      assert.equal(method, 'sendMessage');
      if (blocked.has(payload.chat_id)) {
        const error = new Error('Forbidden: bot was blocked by the user');
        error.response = { error_code: 403 };
        throw error;
      }
      sent.push(payload);
      return { message_id: sent.length };
    };
    Notifier.enabled = true;

    try {
      const inviter = await withTelegram(await signUpUser(uniqueEmail('notify-inviter')));
      const raffle = await Storage.db.raffle.create({
        draw_at: new Date(Date.now() + 3 * 3600_000),
        tickets_from: startedAt,
        prize_gift_id: 'market-1',
        prize_name: 'Test Prize',
        min_tickets: 1,
        friend_min_wager: 10,
      });
      created.push(raffle.id);

      // A friend reaches the bet: one message, not repeated.
      const friend = await withTelegram(await signUpUser(uniqueEmail('notify-friend'), { referrerId: String(inviter.body.id) }));
      await Transactions.increase(friend.body.id, 20, 'deposit', {}, true);
      await Transactions.decrease(friend.body.id, 10, 'purchase', {}, true);
      assert.equal(await Raffle.notifyTickets(raffle), 1);
      assert.equal(await Raffle.notifyTickets(raffle), 0);
      await settle();
      assert.equal(textsFor(inviter).length, 1);
      assert.match(textsFor(inviter)[0], /новый билет.*Test Prize[\s\S]*1 билет/);
      const message = sent.find((item) => item.chat_id === inviter.telegramId);
      assert.equal(message.parse_mode, 'HTML');

      // Language from the profile: the next messages are in English.
      const language = await http.request('/auth/language', { method: 'POST', cookie: inviter.sessionCookie, json: { language: 'en' } });
      assert.equal(language.status, 200);
      const wrongLanguage = await http.request('/auth/language', { method: 'POST', cookie: inviter.sessionCookie, json: { language: 'de' } });
      assert.equal(wrongLanguage.status, 400);

      // Two hours before the draw: one reminder.
      await raffle.update({ draw_at: new Date(Date.now() + 3600_000) });
      assert.equal(await Raffle.remindBeforeDraw(raffle), 1);
      assert.equal(await Raffle.remindBeforeDraw(raffle), 0);
      await settle();
      assert.match(textsFor(inviter).at(-1), /drawn in 2 hours\. You have 1 ticket/);

      // The draw: the winner is told once.
      GiftMarketService.quoteWithdrawal = async () => ({
        giftId: '1', title: 'Test Prize', model: null, modelDocumentId: null, floorStars: 1000, maxStars: 1050, price: 10,
      });
      await raffle.update({ draw_at: new Date() });
      await Raffle.draw(raffle.id);
      await Raffle.sendPendingResults();
      await Raffle.sendPendingResults();
      await settle();
      assert.equal(textsFor(inviter).filter((text) => /You won Test Prize/.test(text)).length, 1);

      // The moderator rejects the prize: the player hears about it.
      await raffle.reload();
      await Transactions.reject(raffle.prize_request_id, 1);
      await settle();
      assert.match(textsFor(inviter).at(-1), /prize <b>Test Prize<\/b> was not given out/);

      // A player who blocked the bot is skipped until they write to it again.
      blocked.add(inviter.telegramId);
      await Notifier.send(inviter.body.id, 'balance_reminder', { balance: 5 });
      await settle();
      assert.ok((await Storage.db.user.findByPk(inviter.body.id)).bot_blocked_at);
      const before = sent.length;
      assert.equal(await Notifier.send(inviter.body.id, 'balance_reminder', { balance: 5 }), false);
      blocked.delete(inviter.telegramId);
      await TelegramPayments.handleUpdate({
        message: { chat: { type: 'private', id: inviter.telegramId }, from: { id: inviter.telegramId, language_code: 'en' }, text: '/start' },
      });
      assert.equal((await Storage.db.user.findByPk(inviter.body.id)).bot_blocked_at, null);
      assert.equal(sent.length, before + 1); // the welcome

      // Money left and no bet for four days: one reminder, in the daytime.
      const idle = await withTelegram(await signUpUser(uniqueEmail('notify-idle')));
      await Transactions.decrease(idle.body.id, 1, 'purchase', {}, true);
      await Storage.db.transaction.update(
        { createdAt: new Date(Date.now() - 4 * 86_400_000) },
        { where: { user_id: idle.body.id, reason: 'purchase' }, silent: true }
      );
      const noon = new Date();
      noon.setUTCHours(12, 0, 0, 0);
      const night = new Date(noon);
      night.setUTCHours(2);
      assert.equal(await Notifier.remindIdle(night), 0);
      assert.ok(await Notifier.remindIdle(noon) >= 1);
      await settle();
      assert.match(textsFor(idle).at(-1), /На вашем балансе <b>99 \$<\/b>/);
      const reminded = textsFor(idle).length;
      await Notifier.remindIdle(noon);
      await settle();
      assert.equal(textsFor(idle).length, reminded);
    } finally {
      Notifier.enabled = false;
      TelegramPayments.callBotApi = originalCallBotApi;
      GiftMarketService.quoteWithdrawal = originalQuote;
      await Storage.db.raffle.destroy({ where: { id: created } });
    }
  });

  await runTest('analytics: events from the apps, the admin report', async () => {
    const player = await signUpUser(uniqueEmail('analytics'));
    const send = (events, cookie = player.sessionCookie) => http.request('/analytics/events', { method: 'POST', cookie, json: { events } });

    // Known events are stored, unknown ones dropped; props are trimmed.
    const stored = await send([
      { name: 'app_open', props: { from: 'bot_raffle_ticket', telegram: true, nested: { a: 1 }, long: 'x'.repeat(200) } },
      { name: 'deposit_open', props: { entry: 'game_bet' } },
      { name: 'onboarding_finish', source: 'crash', props: { skipped: false, step: 3 } },
      { name: 'drop_table', props: {} },
    ]);
    assert.equal(stored.status, 200);
    assert.equal(stored.body.stored, 3);
    const rows = await Storage.db.analyticsEvent.findAll({ where: { user_id: player.body.id }, order: [['id', 'ASC']] });
    assert.deepEqual(rows.map((row) => row.name), ['app_open', 'deposit_open', 'onboarding_finish']);
    assert.equal(rows[0].props.nested, undefined);
    assert.equal(rows[0].props.long.length, 64);
    assert.equal(rows[2].source, 'crash');

    // Too many in one batch, or not signed in: refused.
    assert.equal((await send(Array.from({ length: 21 }, () => ({ name: 'tab_view' })))).status, 400);
    assert.equal((await send([{ name: 'app_open' }], null)).status, 401);

    // A deposit and a bet make it to the report.
    await Transactions.increase(player.body.id, 25, 'deposit', {}, true);
    await Transactions.decrease(player.body.id, 5, 'purchase', {}, true);
    await require('../services/Analytics').track(player.body.id, 'bot_message', { key: 'raffle_ticket', delivered: true }, 'bot');

    const forbidden = await http.request('/admin/analytics', { cookie: player.sessionCookie });
    assert.equal(forbidden.status, 403);

    const admin = await signInAdmin();
    const report = await http.request('/admin/analytics?days=7', { cookie: admin.sessionCookie });
    assert.equal(report.status, 200);
    const step = (name) => report.body.funnel.find((item) => item.step === name);
    assert.ok(step('signed_up').users >= 1);
    assert.ok(step('opened').users >= 1);
    assert.ok(step('onboarding').users >= 1);
    assert.ok(step('deposit_opened').users >= 1);
    assert.ok(step('deposited').users >= 1);
    assert.ok(step('bet_real').users >= 1);
    assert.ok(report.body.activity.dau >= 1);
    assert.equal(report.body.activity.daily.length, 8);
    assert.ok(report.body.money.totals.deposited >= 25);
    const bot = report.body.bot.find((row) => row.key === 'raffle_ticket');
    assert.ok(bot.delivered >= 1);
    assert.ok(bot.opened >= 1);
    assert.ok(report.body.events.some((row) => row.name === 'deposit_open'));
    assert.ok(Array.isArray(report.body.retention.cohorts));
  });

  await runTest('stars treasury: Fragment API order checked, signed from W5, limits, unclear outcome', async () => {
    const { Address, Cell, beginCell, loadMessage } = require('@ton/core');
    const httpClient = http;
    const ConfigData = require('../services/Config').data;
    const StarsTreasury = require('../services/StarsTreasury');
    const TonTreasury = require('../services/TonTreasury');
    const { buildProof, verifyPayment, bounceableOf } = require('../services/StarsTreasury/fragmentClient');

    const saved = { ton: { ...ConfigData.ton }, stars: { ...ConfigData.starsTreasury } };
    const originalChain = StarsTreasury.chain;
    ConfigData.ton.walletVersion = 'v5r1';
    Object.assign(ConfigData.starsTreasury, { enabled: true, recipient: '@market_account', maxTonPerOrder: 5, maxTonPerDay: 3, maxFeePercent: 4, maxUsdPerStar: 0.018 });
    // 1 TON = 5 $: 0.00288 TON a Star is about 0.0144 $.
    const originalTonUsd = StarsTreasury.tonUsd;
    StarsTreasury.tonUsd = async () => 5;

    const middle = Address.parse('EQCfuJpLLy1REIzp0Bf36QpvdStk86ri7jxXY7QggL_RDIcM');
    const stranger = Address.parse('EQBvJ_5LjN8id2vK1Dx57xkuA405hjIc6sc4QpBb1JuA7ilD');
    const payload = beginCell().storeUint(0, 32).storeStringTail('Telegram Stars order').endCell().toBoc().toString('base64');
    const calls = [];
    let orders = 0;
    let payTo = middle;
    let submitFails = null;
    let authBody = null;
    let authWallet = null;

    // The service, as its v3 guide describes it.
    const fakeFragment = {
      async request({ method, url, data, headers }) {
        const path = url.replace('https://api.fragment-api.net', '');
        calls.push({ method, path, auth: headers.Authorization || null, data });
        if (path === '/v3/auth/challenge') return { data: { nonce: 'n1', expires_at: 0 } };
        if (path === '/v3/auth') {
          authBody = data;
          // The service names the wallet it worked out from the key.
          const { wallet: ours } = await TonTreasury.open();
          return { data: { auth_key: 'k'.repeat(64), wallet: { address: (authWallet || ours.address).toRawString(), wallet_type: data.wallet_type } } };
        }
        if (path === '/v3/config') return { data: { network: '-239', middle_wallet: middle.toString(), no_kyc_fee_percent: 3 } };
        if (path === '/v3/orders' && method === 'post') {
          orders += 1;
          const cost = data.amount * 0.0028;
          return { data: {
            success: true,
            order: { id: `o${orders}`, status: 'created', product: 'stars', amount: data.amount, username: data.username, cost, currency: 'TON', valid_until: Math.floor(Date.now() / 1000) + 600 },
            payment: { valid_until: Math.floor(Date.now() / 1000) + 600, network: '-239', messages: [{ address: payTo.toString(), amount: String(Math.round(cost * 1.03 * 1e9)), payload, role: 'middle' }] },
          } };
        }
        if (path === '/v3/orders/submit') {
          if (submitFails) {
            const error = new Error('timeout');
            if (submitFails.status) error.response = { status: submitFails.status, data: submitFails.body };
            throw error;
          }
          return { data: { success: true, message: 'Payment completed', transaction_hash: 'tx1', orders: [{ id: data.orders[0], status: 'success' }] } };
        }
        if (path.startsWith('/v3/orders/')) return { data: { order: { id: path.split('/').pop(), status: 'success' } } };
        throw new Error(`unexpected ${method} ${path}`);
      },
    };

    StarsTreasury.client = null;
    StarsTreasury.fragment().http = fakeFragment;
    StarsTreasury.chain = { open: async () => ({ seqno: async () => 0, balance: async () => 10 }) };

    try {
      // The ton_proof signature is the wallet's own.
      const { wallet, key } = await TonTreasury.open();
      const proof = buildProof({ address: wallet.address, secretKey: key.secretKey, payload: 'p', timestamp: 1700000000 });
      assert.equal(Buffer.from(proof.signature, 'base64').length, 64);

      // The bounce flag follows the address form, as in their SDK.
      assert.equal(bounceableOf(middle.toString({ bounceable: false })), false);
      assert.equal(bounceableOf(middle.toString({ bounceable: true })), true);
      assert.equal(bounceableOf(middle.toRawString()), true);

      // A price: checked and kept, nothing paid.
      const quote = await StarsTreasury.quote(500, 1);
      assert.equal(quote.status, 'quoted');
      assert.ok(Math.abs(quote.ton_cost - 1.442) < 0.001);
      assert.ok(Math.abs(quote.fee_percent - 3) < 0.01);
      assert.deepEqual(calls.filter((call) => call.path.startsWith('/v3/auth')).map((call) => call.path), ['/v3/auth/challenge', '/v3/auth']);
      // Signed in as their SDK does: no cookies, an empty last part, the key
      // in hex, a signature of the treasury key over that payload.
      assert.equal(authBody.proof.payload, 'fragment-api/v3:n1:');
      assert.equal(authBody.fragment_cookies, null);
      assert.equal(authBody.wallet_type, 'v5r1');
      assert.equal(authBody.public_key, key.publicKey.toString('hex'));
      assert.equal(authBody.proof.domain, 'api.fragment-api.net');
      assert.equal(
        authBody.proof.signature,
        buildProof({ address: wallet.address, secretKey: key.secretKey, payload: 'fragment-api/v3:n1:', timestamp: authBody.proof.timestamp }).signature
      );
      const order = calls.find((call) => call.path === '/v3/orders');
      assert.equal(order.auth, `Bearer ${'k'.repeat(64)}`);
      assert.deepEqual({ ...order.data, idempotency_key: undefined }, { product: 'stars', username: 'market_account', amount: 500, kyc: false, show_sender: false, idempotency_key: undefined });

      // Paid: one external message from the W5 treasury, carrying their payload.
      const paid = await StarsTreasury.pay(quote.id, 1);
      assert.equal(paid.status, 'success');
      assert.equal(paid.tx_hash, 'tx1');
      const submit = calls.find((call) => call.path === '/v3/orders/submit');
      const message = loadMessage(Cell.fromBase64(submit.data.boc).beginParse());
      assert.equal(message.info.type, 'external-in');
      assert.ok(message.info.dest.equals(wallet.address));
      assert.ok(message.init, 'a new wallet is deployed by its first message');
      // Even at seqno 0 the message carries a real deadline, before the
      // payment request's (the library would write 0xFFFFFFFF there).
      const signed = message.body.beginParse();
      signed.loadUint(32); // auth_signed_external
      signed.loadUint(32); // wallet id
      const signedUntil = signed.loadUint(32);
      assert.ok(signedUntil < 0xffffffff, 'a deadline, not "valid forever"');
      assert.ok(signedUntil <= Math.floor(new Date(quote.valid_until).getTime() / 1000) - 5, 'not past the payment request');
      assert.ok(signedUntil > Math.floor(Date.now() / 1000));
      assert.equal(signed.loadUint(32), 0, 'seqno');

      // Not twice.
      await assert.rejects(StarsTreasury.pay(quote.id, 1), /success/);

      // Over the day's limit (3 TON, 1.44 spent): refused before signing.
      const second = await StarsTreasury.quote(600, 1);
      await assert.rejects(StarsTreasury.pay(second.id, 1), /daily limit/);
      assert.equal(calls.filter((call) => call.path === '/v3/orders/submit').length, 1);

      // An unknown address in the payment request: refused at the price.
      payTo = stranger;
      await assert.rejects(StarsTreasury.quote(100, 1), /unknown address/);
      payTo = middle;

      // Too dear per Star (or a fee above the limit): refused.
      assert.throws(() => verifyPayment({
        order: { product: 'stars', amount: 100, username: 'market_account', cost: 0.5, valid_until: Math.floor(Date.now() / 1000) + 60 },
        payment: { network: '-239', messages: [{ address: middle.toString(), amount: String(0.6e9), role: 'middle' }] },
        config: { middle_wallet: middle.toString() },
        request: { username: 'market_account', amount: 100 },
        limits: { maxTonPerOrder: 5, maxFeePercent: 4, maxUsdPerStar: 0.018, tonUsd: 5 },
      }), /fee of 20\.00%|per Star/);

      // No TON price: no payment.
      StarsTreasury.tonUsd = async () => null;
      await assert.rejects(StarsTreasury.quote(100, 1), /no TON price/);
      // Too dear in dollars (0.00288 TON a Star at 10 $ is about 0.029 $).
      StarsTreasury.tonUsd = async () => 10;
      await assert.rejects(StarsTreasury.quote(100, 1), /per Star is above 0\.018/);
      StarsTreasury.tonUsd = async () => 5;

      // No answer after sending: "unknown", never paid again; the service
      // then reports it done.
      ConfigData.starsTreasury.maxTonPerDay = 10;
      const third = await StarsTreasury.quote(200, 1);
      submitFails = { status: null };
      await assert.rejects(StarsTreasury.pay(third.id, 1), /may have been sent/);
      let row = await Storage.db.starsTopup.findByPk(third.id);
      assert.equal(row.status, 'unknown');
      submitFails = null;
      await assert.rejects(StarsTreasury.pay(third.id, 1), /unknown/);
      const refreshed = await StarsTreasury.refresh(third.id);
      assert.equal(refreshed.status, 'success');

      // Refused by the service with nothing sent: "failed".
      const fourth = await StarsTreasury.quote(100, 1);
      submitFails = { status: 400, body: { success: false, error_code: 'INSUFFICIENT_BALANCE', message: 'Not enough TON' } };
      await assert.rejects(StarsTreasury.pay(fourth.id, 1), /Not enough TON/);
      row = await Storage.db.starsTopup.findByPk(fourth.id);
      assert.equal(row.status, 'failed');
      submitFails = null;

      // The service signs in some other wallet: no orders at all.
      authWallet = stranger;
      StarsTreasury.client = null;
      StarsTreasury.fragment().http = fakeFragment;
      await Storage.db.appState.destroy({ where: { key: 'fragment_api.auth' } });
      await assert.rejects(StarsTreasury.quote(100, 1), /another wallet/);
      authWallet = null;

      // A v3r2 treasury cannot buy; v4 (TON Space) signs in as "v4r2".
      ConfigData.ton.walletVersion = 'v3r2';
      await assert.rejects(StarsTreasury.quote(100, 1), /not a v4 or W5 wallet/);
      const { walletTypeOf } = require('../services/StarsTreasury/fragmentClient');
      assert.deepEqual([walletTypeOf('v4'), walletTypeOf('v5r1'), walletTypeOf('v3r2')], ['v4r2', 'v5r1', null]);

      // Admins only.
      const player = await signUpUser(uniqueEmail('stars-treasury'));
      const denied = await httpClient.request('/admin/stars', { cookie: player.sessionCookie });
      assert.equal(denied.status, 403);
    } finally {
      Object.assign(ConfigData.ton, saved.ton);
      Object.assign(ConfigData.starsTreasury, saved.stars);
      StarsTreasury.chain = originalChain;
      StarsTreasury.tonUsd = originalTonUsd;
      StarsTreasury.client = null;
      await Storage.db.starsTopup.destroy({ where: {} });
      await Storage.db.appState.destroy({ where: { key: 'fragment_api.auth' } });
    }
  });

  await runTest('stars treasury: Fragment Stars API via a separate payment wallet, USDT, sweep back', async () => {
    const { Address } = require('@ton/core');
    const { mnemonicNew } = require('@ton/crypto');
    const ConfigData = require('../services/Config').data;
    const StarsTreasury = require('../services/StarsTreasury');
    const TonTreasury = require('../services/TonTreasury');
    const { seedOf } = require('../services/StarsTreasury/starsApiClient');

    const saved = { ton: { ...ConfigData.ton }, stars: { ...ConfigData.starsTreasury }, api: { ...ConfigData.starsTreasury.starsApi } };
    const payerWords = (await mnemonicNew()).join(' ');
    ConfigData.ton.walletVersion = 'v5r1';
    ConfigData.ton.usdtMaster = 'EQCxE6mUtQJKFnGfaROTKOt1lZbDiiX1kCixRv7Nw2Id_sDs';
    Object.assign(ConfigData.starsTreasury, { enabled: true, recipient: '@market_account', provider: 'fragment-stars-api', maxTonPerOrder: 20, maxTonPerDay: 60, maxFeePercent: 4, maxUsdPerStar: 0.018 });
    ConfigData.starsTreasury.starsApi = { ...saved.api, paymentMethod: 'usdt_ton', walletMnemonic: payerWords, walletVersion: 'v5r1', gramFloat: 1.2, bufferPercent: 1 };

    const { wallet: treasuryWallet } = await TonTreasury.open();
    const { wallet: payerWallet } = await TonTreasury.fromMnemonic(payerWords, 'v5r1');
    const treasury = treasuryWallet.address.toRawString();
    const payer = payerWallet.address.toRawString();
    const raw = (address) => Address.parse(address).toRawString();

    // The chain: balances, and transfers between our two wallets.
    const balances = new Map([[treasury, { gram: 1, usdt: 10 }], [payer, { gram: 0, usdt: 0 }]]);
    const sends = [];
    StarsTreasury.wallets = {
      treasury: () => TonTreasury.open(),
      payer: () => TonTreasury.fromMnemonic(payerWords, 'v5r1'),
      async balances(address) {
        return { ...(balances.get(raw(address)) || { gram: 0, usdt: 0 }) };
      },
      async send(from, transfers) {
        sends.push({ from, transfers });
        const source = balances.get(from === 'treasury' ? treasury : payer);
        for (const transfer of transfers) {
          const target = balances.get(raw(transfer.to));
          const asset = transfer.asset === 'USDT' ? 'usdt' : 'gram';
          source[asset] -= transfer.amount;
          target[asset] += transfer.amount;
        }
        return { seqno: 1 };
      },
    };

    // The service.
    let usdtPerStar = 0.015;
    let buyFails = null;
    let queueStatus = 'completed';
    const calls = [];
    StarsTreasury.starsApiClient = null;
    StarsTreasury.resolvedPayer = null;
    const fake = {
      async request({ method, url, data }) {
        const path = url.replace('https://api.fragment-api.space', '');
        calls.push({ method, path, data });
        if (path === '/api/v1/prices') {
          return { status: 200, data: { success: true, stars: { price_per_star_ton: '0.015628', price_per_star_usdt_ton: String(usdtPerStar) }, commission_rate_no_kyc: 0.25, cache_expires_at: new Date(Date.now() + 60_000).toISOString() } };
        }
        if (path === '/api/v1/wallet/resolve') return { status: 200, data: { success: true, data: { wallet_address: data.wallet_address } } };
        if (path === '/api/v1/stars/buy') {
          if (buyFails) {
            const error = new Error('request failed');
            if (buyFails.status) error.response = { status: buyFails.status, data: { success: false, error: { code: buyFails.status, error_code: buyFails.code, message: buyFails.message } }, headers: {} };
            throw error;
          }
          // The service pays from the payment wallet: the Stars in USDT,
          // its fee in GRAM.
          const wallet = balances.get(payer);
          wallet.usdt -= data.amount * usdtPerStar;
          wallet.gram -= data.amount * 0.015628 * 0.0025;
          return { status: 202, data: { success: true, data: { request_id: `r${calls.length}`, mode: 'no_kyc', commission_rate: 0.0025 } } };
        }
        if (path.startsWith('/api/v1/queue/')) return { status: 200, data: { success: true, data: { status: queueStatus, result: { transaction_hash: 'tx-stars' } } } };
        throw new Error(`unexpected ${method} ${path}`);
      },
    };
    const originalLater = StarsTreasury.later;
    const later = [];
    StarsTreasury.later = (task) => later.push(task);
    Object.assign(StarsTreasury, { pollMs: 1, fundingWaitMs: 50, purchaseWaitMs: 50 });
    const useFake = () => {
      StarsTreasury.starsApiClient = null;
      require('../services/StarsTreasury/starsApiFlow').client(StarsTreasury).http = fake;
    };
    useFake();

    try {
      // The treasury's own words are never accepted as the payment wallet.
      ConfigData.starsTreasury.starsApi.walletMnemonic = ConfigData.ton.mnemonic;
      await assert.rejects(StarsTreasury.quote(466, 1), /own words/);
      ConfigData.starsTreasury.starsApi.walletMnemonic = payerWords;

      // A price: 466 Stars = 6.99 USDT, the fee about 0.018 GRAM.
      const quote = await StarsTreasury.quote(466, 1);
      assert.equal(quote.status, 'quoted');
      assert.equal(quote.provider, 'fragment-stars-api');
      assert.equal(quote.usdt_cost, 6.99);
      assert.ok(Math.abs(quote.ton_cost - 466 * 0.015628 * 1.0025) < 1e-6);

      // Too little GRAM in the treasury for the top-up: nothing moves.
      await assert.rejects(StarsTreasury.pay(quote.id, 1), /treasury has 1\.0000 GRAM/);
      assert.equal(sends.length, 0);
      assert.equal((await Storage.db.starsTopup.findByPk(quote.id)).status, 'failed');

      // Paid: the treasury tops the payment wallet up (price + 1% in USDT,
      // the GRAM float plus the fee), the service is given that wallet's
      // seed, never the treasury's.
      balances.get(treasury).gram = 3;
      const second = await StarsTreasury.quote(466, 1);
      const paid = await StarsTreasury.pay(second.id, 1);
      assert.equal(paid.status, 'success');
      assert.equal(sends.length, 1);
      assert.equal(sends[0].from, 'treasury');
      assert.deepEqual(sends[0].transfers.map((t) => [t.asset, raw(t.to)]), [['USDT', payer], ['GRAM', payer]]);
      assert.ok(Math.abs(sends[0].transfers[0].amount - 7.0599) < 1e-9, 'the price plus 1%');
      assert.ok(Math.abs(sends[0].transfers[1].amount - (1.2 + 466 * 0.015628 * 0.0025)) < 1e-6);
      const buy = calls.find((call) => call.path === '/api/v1/stars/buy');
      assert.equal(buy.data.seed, seedOf(payerWords));
      assert.notEqual(buy.data.seed, seedOf(ConfigData.ton.mnemonic));
      assert.equal(raw(buy.data.wallet_address), payer);
      assert.deepEqual([buy.data.username, buy.data.amount, buy.data.payment_method], ['@market_account', 466, 'usdt_ton']);
      assert.equal(calls.filter((call) => call.path === '/api/v1/wallet/resolve').length, 1);

      // A minute later the rest of the USDT goes back; the GRAM float stays.
      for (const task of later.splice(0)) await task();
      const sweepBack = sends[1];
      assert.equal(sweepBack.from, 'payer');
      assert.deepEqual(sweepBack.transfers.map((t) => [t.asset, raw(t.to)]), [['USDT', treasury]]);
      assert.ok(balances.get(payer).usdt < 0.01);
      assert.ok(balances.get(payer).gram >= 1.19);

      // The price rose by more than 1% since the quote: refused, nothing sent.
      const third = await StarsTreasury.quote(100, 1);
      usdtPerStar = 0.0152;
      await assert.rejects(StarsTreasury.pay(third.id, 1), /price rose/);
      assert.equal(sends.length, 2);
      usdtPerStar = 0.015;

      // No answer to the purchase: "unknown", never paid again; the queue
      // then says it was done.
      const fourth = await StarsTreasury.quote(100, 1);
      buyFails = { status: null };
      await assert.rejects(StarsTreasury.pay(fourth.id, 1), /may have been made/);
      assert.equal((await Storage.db.starsTopup.findByPk(fourth.id)).status, 'unknown');
      buyFails = null;
      await assert.rejects(StarsTreasury.pay(fourth.id, 1), /unknown/);

      // Refused by the service before anything was signed: "failed".
      const fifth = await StarsTreasury.quote(100, 1);
      buyFails = { status: 400, code: 'INSUFFICIENT_BALANCE', message: 'Not enough USDT' };
      await assert.rejects(StarsTreasury.pay(fifth.id, 1), /Not enough USDT/);
      assert.equal((await Storage.db.starsTopup.findByPk(fifth.id)).status, 'failed');
      buyFails = null;

      // Still in their queue after our wait: "unknown" until it ends.
      const sixth = await StarsTreasury.quote(100, 1);
      queueStatus = 'processing';
      await assert.rejects(StarsTreasury.pay(sixth.id, 1), /still in the service's queue/);
      queueStatus = 'completed';
      assert.equal((await StarsTreasury.refresh(sixth.id)).status, 'success');

      // The admin page: the treasury's USDT and the payment wallet.
      const status = await StarsTreasury.status();
      assert.equal(status.provider, 'fragment-stars-api');
      assert.equal(status.blocker, null);
      assert.equal(raw(status.payer.address), payer);
      assert.ok(status.wallet.balance_usdt > 0);
    } finally {
      Object.assign(ConfigData.ton, saved.ton);
      Object.assign(ConfigData.starsTreasury, saved.stars);
      ConfigData.starsTreasury.starsApi = saved.api;
      StarsTreasury.wallets = null;
      StarsTreasury.starsApiClient = null;
      StarsTreasury.resolvedPayer = null;
      StarsTreasury.later = originalLater;
      delete StarsTreasury.pollMs;
      delete StarsTreasury.fundingWaitMs;
      delete StarsTreasury.purchaseWaitMs;
      await Storage.db.starsTopup.destroy({ where: {} });
    }
  });

  await runTest('profile loads for an account without a role', async () => {
    // Telegram sign-in used to create accounts without a role; the profile
    // endpoint then answered 500 and the app signed the user out.
    const player = await signUpUser(uniqueEmail('no-role'));
    await Storage.db.user.update({ role_id: null }, { where: { id: player.body.id } });

    const identify = await http.request('/auth/identify', { cookie: player.sessionCookie });
    assert.equal(identify.status, 200);
    assert.equal(identify.body.role, 'user');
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

  await runTest('referral rewards: a share of the friends bets, credited to the cent, to collect', async () => {
    const Config = require('../services/Config');
    const ReferralRewards = require('../services/ReferralRewards');
    const previous = { ...Config.data.referral };
    Object.assign(Config.data.referral, { enabled: true, turnoverPercent: 1 });
    try {
      const inviter = await signUpUser(uniqueEmail('ref-inviter'));
      const friend = await signUpUser(uniqueEmail('ref-friend'), { referrerId: String(inviter.body.id) });
      const stranger = await signUpUser(uniqueEmail('ref-stranger'));
      let n = 0;
      const tag = `${Date.now()}-${Math.random().toString(16).slice(2)}`;
      const bet = (user, amount) => Transactions.applyReferencedEntry({
        userId: user.body.id, amount, type: 'decrease', reason: 'purchase', reference: `crash:bet:ref-${tag}-${++n}`, requireFunds: true,
      });
      const pending = async () => (await http.request('/refs/stats', { cookie: inviter.sessionCookie })).body;

      await bet(friend, 10);
      await bet(friend, 5.55);
      await Transactions.applyReferencedEntry({
        userId: friend.body.id, amount: 2, type: 'increase', reason: 'return',
        reference: `crash:refund:ref-${tag}`, reverses: `crash:bet:ref-${tag}-2`,
      }).catch(() => Transactions.increase(friend.body.id, 2, 'return', {}, true));
      // A player without an invite brings nobody anything.
      await bet(stranger, 50);

      await ReferralRewards.accrue();
      // 1% of 13.55 bet, rounded down to the cent.
      let stats = await pending();
      assert.equal(stats.uncollectedTotal, 0.13);
      assert.deepEqual(stats.referral, { enabled: true, turnover_percent: 1 });

      // Nothing new bet: nothing new credited.
      await ReferralRewards.accrue();
      assert.equal((await pending()).uncollectedTotal, 0.13);

      // The fraction left over is credited once it has grown to a cent.
      await bet(friend, 0.5);
      await ReferralRewards.accrue();
      assert.equal((await pending()).uncollectedTotal, 0.14);

      const list = await http.request('/refs/referrals', { cookie: inviter.sessionCookie });
      assert.equal(list.body.find((item) => item.id === friend.body.id)?.earnings, 0.14);

      const before = Number((await Storage.db.user.findByPk(inviter.body.id)).balance);
      const collected = await http.request('/refs/collect', { method: 'POST', cookie: inviter.sessionCookie });
      assert.equal(collected.status, 200);
      assert.equal(collected.body.unclaimed_balance, 0);
      assert.equal(Number((await Storage.db.user.findByPk(inviter.body.id)).balance), Math.round((before + 0.14) * 100) / 100);

      // Collected stays counted: no second credit for the same bets.
      await ReferralRewards.accrue();
      assert.equal((await pending()).uncollectedTotal, 0);
    } finally {
      Object.assign(Config.data.referral, previous);
    }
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
    const originalGetStarsQuote = Pricing.getStarsQuote.bind(Pricing);
    Pricing.getStarsQuote = (balanceAmount) => ({
      balanceAmount: Number(balanceAmount),
      usdAmount: Number(balanceAmount),
      amount: Number(balanceAmount),
      currency: 'XTR',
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
      Pricing.getStarsQuote = originalGetStarsQuote;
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

  await runTest('Crypto Bot invoices convert the payment into TON on the app balance', async () => {
    const ConfigData = require('../services/Config').data;
    const saved = { ...ConfigData.cryptoBot };
    const originalCallApi = CryptoBotPayments.callApi.bind(CryptoBotPayments);
    const originalQuote = Pricing.getCryptoQuote.bind(Pricing);
    const sent = [];
    const player = await signUpUser(uniqueEmail('swap-user'));

    ConfigData.cryptoBot.token = ConfigData.cryptoBot.token || 'test-token';
    ConfigData.cryptoBot.swapTo = 'TON';
    Pricing.getCryptoQuote = async (balanceAmount) => ({
      balanceAmount: Number(balanceAmount),
      methods: { cryptobot: { USDT: { amount: Number(balanceAmount) }, TON: { amount: Number(balanceAmount) / 0.96 }, TRX: { amount: Number(balanceAmount) / 0.3 } } },
    });
    CryptoBotPayments.callApi = async (method, params) => {
      assert.equal(method, 'createInvoice');
      sent.push(params);
      return { invoice_id: 9000 + sent.length, pay_url: 'https://t.me/CryptoBot?start=test' };
    };

    try {
      await CryptoBotPayments.createDepositInvoice(player.body.id, 8, 'USDT');
      await CryptoBotPayments.createDepositInvoice(player.body.id, 8, 'TON');
      ConfigData.cryptoBot.swapTo = '';
      await CryptoBotPayments.createDepositInvoice(player.body.id, 8, 'USDT');

      assert.equal(sent[0].swap_to, 'TON', 'USDT is converted into TON');
      assert.equal(sent[1].swap_to, undefined, 'TON stays TON');
      assert.equal(sent[2].swap_to, undefined, 'switched off');
    } finally {
      Object.assign(ConfigData.cryptoBot, saved);
      CryptoBotPayments.callApi = originalCallApi;
      Pricing.getCryptoQuote = originalQuote;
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

  await runTest('stored balance follows the ledger and debits cannot overdraw', async () => {
    const user = await signUpUser(uniqueEmail('ledger-user'));
    const userId = user.body.id;

    await Transactions.increase(userId, 40, 'win', {}, true);
    await Transactions.decrease(userId, 15.5, 'purchase', {}, true, undefined, { requireFunds: true });

    await assert.rejects(
      () => Transactions.decrease(userId, 1000, 'purchase', {}, true, undefined, { requireFunds: true }),
      (error) => error.status === 409
    );

    // Concurrent credits must all land: each one locks the user row.
    await Promise.all(
      Array.from({ length: 10 }, () => Transactions.increase(userId, 1, 'win', {}, true))
    );

    // Uncollected rewards go to the unclaimed balance until collected.
    await Transactions.increase(userId, 7.25, 'rakeback', {}, false);

    const stored = await Transactions.getBalanceState(userId);
    assert.equal(stored.balance, 134.5);
    assert.equal(stored.unclaimed_balance, 7.25);

    const collected = await Transactions.collect(userId);
    assert.equal(collected.balance, 141.75);
    assert.equal(collected.unclaimed_balance, 0);

    // A full rebuild from the ledger must agree with the incremental value.
    const recalculated = await Transactions.recalculateUserBalance(userId);
    assert.deepEqual(recalculated, collected);
  });

  await runTest('pending deposits are credited once and unpaid ones expire', async () => {
    const user = await signUpUser(uniqueEmail('pending-deposit'));
    const userId = user.body.id;

    const paid = await Transactions.createCryptoBotDepositRequest(userId, 30, 6.5, 'TON', { invoice_id: 424242 });
    assert.equal(paid.transaction.status, 'pending');
    assert.ok(paid.transaction.reason_data.expires_at);

    const firstApply = await Transactions.applyPendingDepositById(paid.transaction.id, { paid_at: new Date().toISOString() });
    assert.equal(firstApply.balance, 130);
    assert.equal(firstApply.transaction.status, 'completed');

    const secondApply = await Transactions.applyPendingDepositById(paid.transaction.id);
    assert.equal(secondApply.balance, 130);

    const unpaid = await Transactions.createCryptoBotDepositRequest(userId, 10, 2, 'TON', { invoice_id: 424243 });
    assert.equal(await Transactions.expirePendingDepositById(unpaid.transaction.id), true);
    assert.equal(await Transactions.expirePendingDepositById(paid.transaction.id), false);

    const stillPending = await Transactions.getPendingCryptoBotDepositRequests();
    assert.equal(stillPending.some((item) => item.id === unpaid.transaction.id), false);

    const history = await http.request('/transactions/history', {
      cookie: user.sessionCookie
    });

    assert.equal(history.status, 200);
    assert.equal(history.body.find((item) => item.id === unpaid.transaction.id).status, 'expired');
    assert.equal((await Transactions.getBalanceState(userId)).balance, 130);

    // Bulk expiry only touches requests older than the cutoff.
    const fresh = await Transactions.createCryptoBotDepositRequest(userId, 5, 1, 'TON', { invoice_id: 424244 });
    await Transactions.expireStalePendingDeposits('deposit_cryptobot', new Date(Date.now() - 60_000));
    assert.equal(
      (await Transactions.getPendingCryptoBotDepositRequests()).some((item) => item.id === fresh.transaction.id),
      true
    );
    assert.equal(await Transactions.expireStalePendingDeposits('deposit_cryptobot', new Date(Date.now() + 60_000)) >= 1, true);
    assert.equal(
      (await Transactions.getPendingCryptoBotDepositRequests()).some((item) => item.id === fresh.transaction.id),
      false
    );
  });

  await runTest('Telegram Stars payment is credited exactly once', async () => {
    const starsUser = await signUpUser(uniqueEmail('stars-user'));
    const userId = starsUser.body.id;

    await Storage.db.user.update({ telegram_id: 777002 }, { where: { id: userId } });

    const message = {
      from: { id: 777002 },
      successful_payment: {
        currency: 'XTR',
        total_amount: 1334,
        invoice_payload: `topup:${userId}:20:1334:${Date.now()}`,
        telegram_payment_charge_id: `charge-${Date.now()}-${Math.random().toString(16).slice(2)}`,
        provider_payment_charge_id: null,
      }
    };

    await TelegramPayments.handleSuccessfulPayment(message);
    // The same update delivered again (for example after a restart).
    await TelegramPayments.handleSuccessfulPayment(message);

    assert.equal((await Transactions.getBalanceState(userId)).balance, 120);

    // A payload that can never be applied is skipped instead of thrown.
    await TelegramPayments.handleSuccessfulPayment({
      from: { id: 777002 },
      successful_payment: { ...message.successful_payment, invoice_payload: 'garbage' }
    });

    // Amounts in cents: quoted to the cent, credited to the cent; finer ones
    // never make it into a payload.
    assert.equal(Pricing.getStarsQuote(8.25).balanceAmount, 8.25);
    assert.equal(Pricing.getStarsQuote(0.29).balanceAmount, 1);
    assert.equal(Pricing.getStarsQuote(12.294).balanceAmount, 12.29);
    const cents = Pricing.getStarsQuote(8.29);
    await TelegramPayments.handleSuccessfulPayment({
      from: { id: 777002 },
      successful_payment: {
        ...message.successful_payment,
        total_amount: cents.amount,
        invoice_payload: `topup:${userId}:8.29:${cents.amount}:${Date.now()}`,
        telegram_payment_charge_id: `charge-cents-${Date.now()}`,
      }
    });
    assert.equal((await Transactions.getBalanceState(userId)).balance, 128.29);
    await TelegramPayments.handleSuccessfulPayment({
      from: { id: 777002 },
      successful_payment: {
        ...message.successful_payment,
        invoice_payload: `topup:${userId}:8.295:1334:${Date.now()}`,
        telegram_payment_charge_id: `charge-fine-${Date.now()}`,
      }
    });
    assert.equal((await Transactions.getBalanceState(userId)).balance, 128.29);
  });

  await runTest('Stars deposits wait before withdrawal and a refund takes them back', async () => {
    const DepositsConfig = require('../services/Config').data.deposits;
    const savedDays = DepositsConfig.starsHoldDays;
    DepositsConfig.starsHoldDays = 21;
    const player = await signUpUser(uniqueEmail('stars-hold'));
    const userId = player.body.id;
    await Storage.db.user.update({ telegram_id: 777095 }, { where: { id: userId } });
    const startBalance = (await Transactions.getBalanceState(userId)).balance;
    const chargeId = `charge-hold-${Date.now()}`;
    const quote = Pricing.getStarsQuote(20);

    try {
      await TelegramPayments.handleSuccessfulPayment({
        from: { id: 777095 },
        successful_payment: { currency: 'XTR', total_amount: quote.amount, invoice_payload: `topup:${userId}:20:${quote.amount}:${Date.now()}`, telegram_payment_charge_id: chargeId },
      });
      assert.equal((await Transactions.getBalanceState(userId)).balance, startBalance + 20);

      // The 20 from Stars are held; the rest of the balance is not.
      const options = await http.request('/transactions/withdraw/options', { cookie: player.sessionCookie });
      assert.equal(options.body.stars_hold.amount, 20);
      const until = new Date(options.body.stars_hold.until).getTime();
      assert.ok(Math.abs(until - (Date.now() + 21 * 86_400_000)) < 60_000);

      const withdraw = (value) => http.request('/transactions/withdraw', { method: 'POST', cookie: player.sessionCookie, json: { method: 'cryptobot', value } });
      const tooMuch = await withdraw(startBalance + 1);
      assert.equal(tooMuch.status, 409);
      assert.equal(tooMuch.body.details?.find((detail) => detail.path === 'code')?.message, 'stars_hold');
      const allowed = await withdraw(startBalance);
      assert.equal(allowed.status, 200);

      // Refunded by the store: the 20 are taken back (below zero if spent),
      // once, and no longer held.
      const refund = { from: { id: 777095 }, chat: { id: 777095 }, refunded_payment: { currency: 'XTR', total_amount: quote.amount, invoice_payload: 'x', telegram_payment_charge_id: chargeId } };
      await TelegramPayments.handleUpdate({ message: refund });
      await TelegramPayments.handleUpdate({ message: refund });
      assert.equal((await Transactions.getBalanceState(userId)).balance, 0);
      assert.equal((await Transactions.getStarsHold(userId)).amount, 0);
      const refunds = await Storage.db.transaction.count({ where: { user_id: userId, reason: 'deposit_refund' } });
      assert.equal(refunds, 1);

      // Older than the hold: free to withdraw.
      DepositsConfig.starsHoldDays = 0;
      assert.equal((await Transactions.getStarsHold(userId)).amount, 0);
    } finally {
      DepositsConfig.starsHoldDays = savedDays;
    }
  });

  await runTest('USDT straight to the player\'s own BSC address: address, minimum, credited once', async () => {
    const ChainDeposits = require('../services/ChainDeposits');
    const ConfigData = require('../services/Config').data;
    const saved = { ...ConfigData.chainDeposits, bsc: { ...ConfigData.chainDeposits.bsc } };
    const player = await signUpUser(uniqueEmail('chain-deposit'));
    const userId = player.body.id;
    const start = (await Transactions.getBalanceState(userId)).balance;

    // The network: a fixed head and the transfers we put in.
    let transfers = [];
    const scanned = [];
    const fakeNetwork = {
      configured: () => true,
      addressAt: (index) => `0x${String(index).padStart(40, 'a')}`,
      head: async () => 1000,
      transfers: async (from, to, addresses) => {
        scanned.push({ from, to, addresses });
        return transfers.filter((t) => t.block >= from && t.block <= to && addresses.includes(t.to));
      },
    };
    const request = (json) => http.request('/transactions/deposit/chain/address', { method: 'POST', cookie: player.sessionCookie, json });

    try {
      // Off: not offered.
      ConfigData.chainDeposits.enabled = false;
      assert.equal((await request({ network: 'bsc' })).status, 409);

      Object.assign(ConfigData.chainDeposits, { enabled: true, minUsdt: 1 });
      Object.assign(ConfigData.chainDeposits.bsc, { enabled: true, confirmations: 15, blockRange: 1000, startBlock: 900, xpub: 'x' });
      ChainDeposits.networks.bsc = fakeNetwork;
      await Storage.db.appState.destroy({ where: { key: 'chain_deposits.bsc.cursor' } });

      const options = await http.request('/transactions/deposit/chain', { cookie: player.sessionCookie });
      assert.equal(options.body.networks.find((n) => n.network === 'bsc').available, true);

      // One permanent address per player.
      const first = await request({ network: 'bsc' });
      const second = await request({ network: 'bsc' });
      assert.equal(first.status, 200);
      assert.equal(first.body.address, fakeNetwork.addressAt(userId));
      assert.equal(second.body.address, first.body.address);
      assert.equal((await request({ network: 'eth' })).status, 400);
      const address = first.body.address;

      // Below the minimum: kept, not credited.
      transfers = [{ txHash: '0xaaa', logIndex: 1, to: address, amount: 0.4, block: 950 }];
      let step = await ChainDeposits.scan('bsc');
      assert.deepEqual([step.from, step.to], [900, 985]); // up to head - confirmations
      assert.equal((await Transactions.getBalanceState(userId)).balance, start);
      assert.equal(await Storage.db.chainDeposit.count({ where: { user_id: userId, status: 'pending' } }), 1);

      // Not yet confirmed: not seen until the head moves on.
      transfers.push({ txHash: '0xbbb', logIndex: 0, to: address, amount: 0.7, block: 990 });
      step = await ChainDeposits.scan('bsc');
      assert.equal(step.found, 0);
      fakeNetwork.head = async () => 1010;
      await ChainDeposits.scan('bsc');
      // Together they pass the minimum: 1.10 credited at once.
      assert.equal((await Transactions.getBalanceState(userId)).balance, Math.round((start + 1.1) * 100) / 100);
      const entry = await Storage.db.transaction.findOne({ where: { user_id: userId, reason: 'deposit_chain' } });
      assert.equal(Number(entry.amount), 1.1);
      assert.equal(entry.reason_data.network, 'bsc');
      assert.equal(entry.reason_data.tx_hashes.length, 2);

      // The same payment again (a rescan): nothing more.
      await Storage.db.appState.destroy({ where: { key: 'chain_deposits.bsc.cursor' } });
      await ChainDeposits.scan('bsc');
      assert.equal((await Transactions.getBalanceState(userId)).balance, Math.round((start + 1.1) * 100) / 100);
      assert.equal(await Storage.db.transaction.count({ where: { user_id: userId, reason: 'deposit_chain' } }), 1);
    } finally {
      Object.assign(ConfigData.chainDeposits, saved);
      ConfigData.chainDeposits.bsc = saved.bsc;
      delete ChainDeposits.networks.bsc;
      await Storage.db.appState.destroy({ where: { key: 'chain_deposits.bsc.cursor' } });
    }
  });

  await runTest('USDT on TRON through CCPayment: signed calls, webhook read back, risky kept aside, poller', async () => {
    const ChainDeposits = require('../services/ChainDeposits');
    const { CCPaymentClient, signOf } = require('../services/ChainDeposits/ccpayment');
    const ConfigData = require('../services/Config').data;
    const saved = { ...ConfigData.chainDeposits, tron: { ...ConfigData.chainDeposits.tron }, ccpayment: { ...ConfigData.chainDeposits.ccpayment } };
    const player = await signUpUser(uniqueEmail('ccpayment'));
    const userId = player.body.id;
    const reference = `user-${userId}`;
    const start = (await Transactions.getBalanceState(userId)).balance;
    const balance = async () => (await Transactions.getBalanceState(userId)).balance;

    // CCPayment, as its v2 API describes it.
    const records = new Map();
    let listed = [];
    const calls = [];
    const fake = {
      async request({ url, data, headers }) {
        const method = url.split('/').pop();
        // Every call is signed: HMAC-SHA256(secret, appId + timestamp + body).
        assert.equal(headers.Appid, 'app-1');
        assert.equal(headers.Sign, signOf({ appId: 'app-1', appSecret: 'secret-1', timestamp: headers.Timestamp, body: data }));
        const body = JSON.parse(data);
        calls.push({ method, body });
        const ok = (payload) => ({ data: { code: 10000, msg: 'success', data: payload } });
        if (method === 'getCoinList') return ok({ coins: [{ coinId: 1280, symbol: 'USDT', networks: { TRX: { minimumDepositAmount: '2', canDeposit: true }, BSC: { minimumDepositAmount: '0.5' } } }] });
        if (method === 'getOrCreateAppDepositAddress') return ok({ address: `T${body.referenceId}`, memo: '' });
        if (method === 'getAppDepositRecord') return ok({ record: records.get(body.recordId) || null });
        if (method === 'getAppDepositRecordList') return ok({ records: listed, nextId: '' });
        if (method === 'addressUnbinding') return ok({});
        throw new Error(`unexpected ${method}`);
      },
    };
    const recordOf = (recordId, amount, extra = {}) => ({
      recordId, referenceId: reference, coinId: 1280, coinSymbol: 'USDT', chain: 'TRX', toAddress: `T${reference}`, amount: String(amount), status: 'Success', isFlaggedAsRisky: false, txId: `tx-${recordId}`, ...extra,
    });
    const webhook = (json, appId = 'app-1') => http.request('/webhooks/ccpayment', { method: 'POST', json, headers: { Appid: appId, Timestamp: '1', Sign: 'x' } });

    try {
      Object.assign(ConfigData.chainDeposits, { enabled: true, minUsdt: 1 });
      Object.assign(ConfigData.chainDeposits.tron, { enabled: true, chain: 'TRX' });
      Object.assign(ConfigData.chainDeposits.ccpayment, { appId: 'app-1', appSecret: 'secret-1', referencePrefix: 'user-' });
      ChainDeposits.ccpaymentClient = new CCPaymentClient({ appId: 'app-1', appSecret: 'secret-1', baseUrl: 'https://ccp.test', http: fake });
      await Storage.db.appState.destroy({ where: { key: 'chain_deposits.tron.ccpayment_since' } });

      // The player's TRON address comes from CCPayment, once; the minimum is
      // theirs (2) when above ours (1).
      const address = await http.request('/transactions/deposit/chain/address', { method: 'POST', cookie: player.sessionCookie, json: { network: 'tron' } });
      assert.equal(address.status, 200);
      assert.deepEqual([address.body.address, address.body.label, address.body.min_usdt], [`T${reference}`, 'TRC20', 2]);
      assert.equal(address.body.below_min_lost, true, 'their minimum binds: less is lost');
      // Ours above theirs: smaller payments wait and add up, nothing is lost.
      ConfigData.chainDeposits.minUsdt = 3;
      const higherOurs = await http.request('/transactions/deposit/chain/address', { method: 'POST', cookie: player.sessionCookie, json: { network: 'tron' } });
      assert.deepEqual([higherOurs.body.min_usdt, higherOurs.body.below_min_lost], [3, false]);
      ConfigData.chainDeposits.minUsdt = 1;
      await http.request('/transactions/deposit/chain/address', { method: 'POST', cookie: player.sessionCookie, json: { network: 'tron' } });
      assert.equal(calls.filter((c) => c.method === 'getOrCreateAppDepositAddress').length, 1);
      assert.deepEqual(calls.find((c) => c.method === 'getOrCreateAppDepositAddress').body, { referenceId: reference, chain: 'TRX' });

      // A webhook is only a trigger: the payment is read back, then credited.
      records.set('r1', recordOf('r1', 5));
      let answer = await webhook({ type: 'DirectDeposit', msg: { recordId: 'r1', referenceId: reference, coinId: 1280, coinSymbol: 'USDT', status: 'Success', isFlaggedAsRisky: false } });
      assert.deepEqual([answer.status, answer.body], [200, 'Success']);
      assert.equal(await balance(), Math.round((start + 5) * 100) / 100);
      // Again (CCPayment retries): nothing more.
      await webhook({ type: 'DirectDeposit', msg: { recordId: 'r1' } });
      assert.equal(await balance(), Math.round((start + 5) * 100) / 100);

      // A payment to another installation's address (a developer's machine
      // on the same CCPayment app, "dev-user-<id>"): not credited here.
      records.set('r-dev', recordOf('r-dev', 7, { referenceId: `dev-${reference}` }));
      answer = await webhook({ type: 'DirectDeposit', msg: { recordId: 'r-dev' } });
      assert.deepEqual([answer.status, answer.body], [200, 'Success']);
      assert.equal(await balance(), Math.round((start + 5) * 100) / 100);

      // Someone else's app id: refused. A webhook CCPayment does not confirm:
      // nothing credited.
      assert.equal((await webhook({ type: 'DirectDeposit', msg: { recordId: 'r1' } }, 'other')).status, 401);
      records.set('r2', recordOf('r2', 50, { status: 'Processing' }));
      await webhook({ type: 'DirectDeposit', msg: { recordId: 'r2', status: 'Success' } });
      await webhook({ type: 'DirectDeposit', msg: { recordId: 'r-forged', status: 'Success' } });
      assert.equal(await balance(), Math.round((start + 5) * 100) / 100);

      // Flagged as risky: kept aside, not credited.
      records.set('r3', recordOf('r3', 7, { isFlaggedAsRisky: true }));
      await webhook({ type: 'DirectDeposit', msg: { recordId: 'r3' } });
      assert.equal(await balance(), Math.round((start + 5) * 100) / 100);
      assert.equal((await Storage.db.chainDeposit.findOne({ where: { tx_hash: 'ccpayment:r3' } })).status, 'risky');

      // A lost webhook: the poller finds the payments. 1.5 is below the
      // minimum and waits; with 1 more they are credited together.
      listed = [recordOf('r4', 1.5)];
      await ChainDeposits.pollCCPayment();
      assert.equal(await balance(), Math.round((start + 5) * 100) / 100);
      listed = [recordOf('r4', 1.5), recordOf('r5', 1)];
      await ChainDeposits.pollCCPayment();
      assert.equal(await balance(), Math.round((start + 7.5) * 100) / 100);

      // A risky address: released and forgotten; the next request gets a new one.
      await webhook({ chainId: 'TRX', address: `T${reference}`, riskAt: 1700000000 });
      assert.equal(await Storage.db.depositAddress.count({ where: { user_id: userId, network: 'tron' } }), 0);
      assert.ok(calls.some((c) => c.method === 'addressUnbinding'));
    } finally {
      Object.assign(ConfigData.chainDeposits, saved);
      ConfigData.chainDeposits.tron = saved.tron;
      ConfigData.chainDeposits.ccpayment = saved.ccpayment;
      ChainDeposits.ccpaymentClient = null;
      await Storage.db.appState.destroy({ where: { key: 'chain_deposits.tron.ccpayment_since' } });
    }
  });

  await runTest('Crypto Bot invoices carry Crypto Pay\'s fee on top', async () => {
    const CryptoConfig = require('../services/Config').data.cryptoBot;
    const savedFee = CryptoConfig.payerFeePercent;
    const originalFetch = Pricing.fetchMarketRates.bind(Pricing);
    Pricing.cache = null;
    Pricing.lastFailureAt = 0;
    Pricing.fetchMarketRates = async () => ({ updatedAt: new Date().toISOString(), assets: { TON: { usd: 2 }, USDT: { usd: 1 }, TRX: { usd: 0.25 } } });

    try {
      CryptoConfig.payerFeePercent = 3;
      let quote = await Pricing.getQuote(10);
      // 10 / 0.97 = 10.309..., rounded up: what reaches the app covers 10.
      assert.equal(quote.methods.cryptobot.USDT.amount, 10.31);
      assert.equal(quote.cryptobotFeePercent, 3);
      assert.ok(quote.methods.cryptobot.USDT.amount * 0.97 >= 10);
      // The TON wallet has no such fee.
      assert.equal(quote.methods.wallet.amount, 5);

      CryptoConfig.payerFeePercent = 0;
      quote = await Pricing.getQuote(10);
      assert.equal(quote.methods.cryptobot.USDT.amount, 10);
    } finally {
      CryptoConfig.payerFeePercent = savedFee;
      Pricing.fetchMarketRates = originalFetch;
      Pricing.cache = null;
    }
  });

  await runTest('wallet listener credits exact payments once and rejects short or late ones', async () => {
    const walletListener = require('../controllers/Wallet');
    const walletUser = await signUpUser(uniqueEmail('wallet-listener'));
    const userId = walletUser.body.id;
    const originalGetQuote = Pricing.getQuote.bind(Pricing);
    Pricing.getQuote = async (balanceAmount) => ({
      balanceAmount: Number(balanceAmount),
      usdAmount: Number(balanceAmount),
      updatedAt: new Date().toISOString(),
      ratesAvailable: true,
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

    const buildPayment = (request, overrides = {}) => ({
      lt: String(overrides.lt || 1000),
      now: overrides.now || Math.floor(Date.now() / 1000),
      hash: overrides.hash || `hash-${Math.random().toString(16).slice(2)}`,
      in_msg: {
        value: String(overrides.value ?? Math.round(request.paymentAmount * 1_000_000_000)),
        source: 'UQDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDD',
        message_content: { decoded: { comment: request.memo } },
      }
    });

    try {
      await Transactions.connectWallet(userId, {
        address: 'UQDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDD',
        chain: 0,
        publicKey: 'wallet-public-key',
        walletStateInit: 'wallet-state-init'
      });

      const request = await Transactions.createWalletDepositRequest(userId, 12);

      // One nanoton short: not credited.
      await walletListener.processTransaction(
        buildPayment(request, { value: Math.round(request.paymentAmount * 1_000_000_000) - 1 })
      );
      assert.equal((await Transactions.getBalanceState(userId)).balance, 100);

      await walletListener.processTransaction(buildPayment(request));
      assert.equal((await Transactions.getBalanceState(userId)).balance, 112);

      // The same payment seen again does not credit twice.
      await walletListener.processTransaction(buildPayment(request));
      assert.equal((await Transactions.getBalanceState(userId)).balance, 112);

      // Paid a day after the deadline: left for manual review.
      const lateRequest = await Transactions.createWalletDepositRequest(userId, 5);
      await walletListener.processTransaction(
        buildPayment(lateRequest, { now: Math.floor(Date.now() / 1000) + 86_400 })
      );
      assert.equal((await Transactions.getBalanceState(userId)).balance, 112);

      const history = await Transactions.getTransactions(userId);
      assert.equal(history.find((item) => item.id === lateRequest.transaction.id).status, 'expired');
    } finally {
      Pricing.getQuote = originalGetQuote;
    }
  });

  await runTest('deposit creation is rate limited per user', async () => {
    const limitedUser = await signUpUser(uniqueEmail('rate-limited'));
    const statuses = [];

    // No wallet is connected, so allowed requests answer 409 without creating
    // anything; only the limiter can answer 429.
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const response = await http.request('/transactions/deposit/wallet', {
        method: 'POST',
        cookie: limitedUser.sessionCookie,
        json: {
          balanceAmount: 10
        }
      });
      statuses.push(response.status);
    }

    assert.equal(statuses.slice(0, 6).includes(429), false);
    assert.equal(statuses[6], 429);
    assert.equal(statuses[7], 429);

    const tooLarge = await http.request('/transactions/quote?balanceAmount=100000000', {
      cookie: limitedUser.sessionCookie
    });

    assert.equal(tooLarge.status, 400);
  });

  await runTest('game API rejects calls without the shared game key', async () => {
    const player = await signUpUser(uniqueEmail('game-api'));
    const linkResponse = await http.request('/games/link?id=1', {
      cookie: player.sessionCookie
    });

    assert.equal(linkResponse.status, 200);
    const token = linkResponse.body.token;
    assert.ok(token);

    const gameKey = require('../services/Config').data.api.gameKey;
    const callTransaction = (headers, body) => http.request('/api/transaction', {
      method: 'POST',
      headers,
      json: { token, ...body }
    });

    // The player's own token is not enough to credit a win.
    const noKey = await callTransaction({}, { type: 'win', value: 500 });
    assert.equal(noKey.status, 401);

    const wrongKey = await callTransaction({ 'X-Game-Api-Key': 'not-the-key' }, { type: 'win', value: 500 });
    assert.equal(wrongKey.status, 401);

    // The key is not accepted from the body or the query string.
    const keyInBody = await callTransaction({}, { type: 'win', value: 500, secret: gameKey });
    assert.equal(keyInBody.status, 401);

    const identifyNoKey = await http.request(`/api/identify?token=${encodeURIComponent(token)}&secret=${encodeURIComponent(gameKey)}`);
    assert.equal(identifyNoKey.status, 401);

    assert.equal((await Transactions.getBalanceState(player.body.id)).balance, 100);

    // A game server with the key works as before.
    const identify = await http.request(`/api/identify?token=${encodeURIComponent(token)}`, {
      headers: { 'X-Game-Api-Key': gameKey }
    });
    assert.equal(identify.status, 200);
    assert.equal(identify.body.id, player.body.id);

    const purchase = await callTransaction({ 'X-Game-Api-Key': gameKey }, { type: 'purchase', value: 30 });
    assert.equal(purchase.status, 200);
    assert.equal(purchase.body.balance, 70);

    const win = await callTransaction({ 'X-Game-Api-Key': gameKey }, { type: 'win', value: 45 });
    assert.equal(win.status, 200);
    assert.equal(win.body.balance, 115);

    const overdraw = await callTransaction({ 'X-Game-Api-Key': gameKey }, { type: 'purchase', value: 1000 });
    assert.equal(overdraw.status, 409);

    // After the 15-minute game token has expired the game server names the
    // player by platform id: bets and wins keep working all session long.
    const byIdNoKey = await http.request('/api/transaction', {
      method: 'POST',
      json: { user_id: player.body.id, type: 'win', value: 500 }
    });
    assert.equal(byIdNoKey.status, 401);

    const expiredToken = require('jsonwebtoken').sign(
      { type: 'game', userId: player.body.id, sessionId: 1 },
      require('../services/Config').data.api.secret,
      { issuer: 'gaming-platform', expiresIn: -10 }
    );
    const withExpired = await callTransaction({ 'X-Game-Api-Key': gameKey }, { token: expiredToken, type: 'purchase', value: 5 });
    assert.equal(withExpired.status, 401);

    const byId = await http.request('/api/transaction', {
      method: 'POST',
      headers: { 'X-Game-Api-Key': gameKey },
      json: { user_id: player.body.id, type: 'purchase', value: 5 }
    });
    assert.equal(byId.status, 200);
    assert.equal(byId.body.balance, 110);

    const identifyById = await http.request(`/api/identify?user_id=${player.body.id}`, {
      headers: { 'X-Game-Api-Key': gameKey }
    });
    assert.equal(identifyById.status, 200);
    assert.equal(identifyById.body.balance, 110);

    const nobody = await http.request('/api/identify', { headers: { 'X-Game-Api-Key': gameKey } });
    assert.equal(nobody.status, 400);

    // Referenced operations are applied once, whatever the number of retries.
    const game = (json) => http.request('/api/transaction', {
      method: 'POST',
      headers: { 'X-Game-Api-Key': gameKey },
      json: { user_id: player.body.id, ...json }
    });
    const balance = async () => (await Transactions.getBalanceState(player.body.id)).balance;
    const ref = `crash:bet:${Date.now()}`;

    const [betA, betB] = await Promise.all([
      game({ type: 'purchase', value: 10, reference: ref }),
      game({ type: 'purchase', value: 10, reference: ref }),
    ]);
    assert.equal(betA.status, 200);
    assert.equal(betB.status, 200);
    assert.equal(await balance(), 100, 'one debit of 10 for two identical requests');

    const winRef = ref.replace('bet', 'win');
    await game({ type: 'win', value: 25, reference: winRef });
    const winAgain = await game({ type: 'win', value: 25, reference: winRef });
    assert.equal(winAgain.body.replayed, true);
    assert.equal(await balance(), 125);

    // A refund only gives back a bet that was really taken, and only once.
    const ghost = await game({ type: 'return', value: 10, reference: 'crash:refund:ghost', reverses: 'crash:bet:ghost' });
    assert.equal(ghost.body.skipped, true);
    assert.equal(await balance(), 125);

    const refundRef = ref.replace('bet', 'refund');
    await game({ type: 'return', value: 999, reference: refundRef, reverses: ref });
    await game({ type: 'return', value: 999, reference: refundRef, reverses: ref });
    assert.equal(await balance(), 135, 'refunds the 10 the bet took, once');

    const stranger = await signUpUser(uniqueEmail('game-api-stranger'));
    const stolen = await http.request('/api/transaction', {
      method: 'POST',
      headers: { 'X-Game-Api-Key': gameKey },
      json: { user_id: stranger.body.id, type: 'win', value: 25, reference: winRef }
    });
    assert.equal(stolen.status, 409);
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

  await runTest('demo report joins the game server demo players with deposits', async () => {
    const Config = require('../services/Config');
    const newcomer = (await signUpUser(uniqueEmail('demo-newcomer'))).body.id;
    const veteran = (await signUpUser(uniqueEmail('demo-veteran'))).body.id;
    const browser = (await signUpUser(uniqueEmail('demo-browser'))).body.id;
    const hoursAgo = (hours) => new Date(Date.now() - hours * 3600e3).toISOString();

    // Newcomer: demo 2 hours ago, then a Crypto Bot deposit now.
    await Transactions.increase(newcomer, 25, 'deposit_cryptobot', {}, true);
    // Veteran: had deposited before trying demo.
    const old = await Transactions.increase(veteran, 10, 'deposit', {}, true);
    await Storage.db.sequelize.query(
      `UPDATE "transactions" SET "executed_at" = :at WHERE "user_id" = :userId AND "reason" = 'deposit'`,
      { replacements: { at: hoursAgo(5), userId: veteran } }
    );
    assert.ok(old);
    // Browser: a win is not a deposit.
    await Transactions.increase(browser, 3, 'win', {}, true);

    const row = (userId, extra) => ({
      external_id: userId,
      first_demo_at: hoursAgo(2),
      last_demo_at: hoursAgo(1),
      demo_rounds: 4,
      demo_wagered: 8000,
      demo_returned: 5000,
      demo_resets: 0,
      first_real_at: null,
      real_rounds: 0,
      real_rounds_after_demo: 0,
      first_real_after_demo_at: null,
      ...extra,
    });

    let receivedKey = null;
    const fakeGame = require('http').createServer((req, res) => {
      receivedKey = req.headers['x-game-api-key'];
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({
        players: [
          row(newcomer, { real_rounds_after_demo: 2, demo_rounds: 6 }),
          row(veteran),
          row(browser, { demo_resets: 1, demo_rounds: 2 }),
        ],
      }));
    });
    await new Promise((resolve) => fakeGame.listen(0, '127.0.0.1', resolve));

    const previousUrl = Config.data.games.crashInternalUrl;
    Config.data.games.crashInternalUrl = `http://127.0.0.1:${fakeGame.address().port}`;

    try {
      const admin = await signInAdmin();
      const response = await http.request('/admin/demo-stats?days=7&details=1', { cookie: admin.sessionCookie });

      assert.equal(response.status, 200);
      assert.equal(receivedKey, Config.data.api.gameKey);

      const { summary, players } = response.body;
      assert.equal(summary.demo_players, 3);
      assert.equal(summary.demo_rounds, 12);
      assert.equal(summary.median_demo_rounds, 4);
      assert.equal(summary.players_with_resets, 1);
      assert.equal(summary.played_real_after_demo, 1);
      assert.equal(summary.newcomers, 2, 'the veteran deposited before demo');
      assert.equal(summary.newcomers_deposited, 1);
      assert.equal(summary.newcomers_deposit_percent, 50);
      assert.equal(summary.newcomers_deposited_amount, 25);
      assert.ok(summary.median_hours_to_deposit >= 1.9 && summary.median_hours_to_deposit <= 2.1);

      const veteranRow = players.find((player) => player.user_id === veteran);
      assert.equal(veteranRow.deposited_before_demo, true);
      assert.equal(veteranRow.demo_wagered, 8);

      const denied = await http.request('/admin/demo-stats', {
        cookie: (await signUpUser(uniqueEmail('demo-regular'))).sessionCookie,
      });
      assert.equal(denied.status, 403);
    } finally {
      Config.data.games.crashInternalUrl = previousUrl;
      await new Promise((resolve) => fakeGame.close(resolve));
    }
  });

  await runTest('sign-up, referral and payout loopholes are closed', async () => {
    const Config = require('../services/Config');
    const { sign } = require('@tma.js/init-data-node');
    const signInTelegram = (user, startParam) => http.request('/auth/telegram', {
      method: 'POST',
      json: {
        tgData: sign(
          { user, ...(startParam ? { start_param: startParam } : {}) },
          Config.data.telegram.secret,
          new Date()
        )
      }
    });
    const userByTelegram = (telegramId) => Storage.db.user.findOne({ where: { telegram_id: telegramId } });

    // No free money on sign-up unless a bonus is configured.
    const previousBonus = Config.data.registrationBonus;
    Config.data.registrationBonus = 0;
    try {
      const fresh = await signUpUser(uniqueEmail('no-bonus'));
      assert.equal((await Transactions.getBalanceState(fresh.body.id)).balance, 0);
      const freshTelegram = await signInTelegram({ id: 880001, first_name: 'Fresh' });
      assert.equal(freshTelegram.status, 200);
      assert.equal((await userByTelegram(880001)).balance, 0);
    } finally {
      Config.data.registrationBonus = previousBonus;
    }

    // A player cannot create links with a rakeback share or agent links.
    const player = await signUpUser(uniqueEmail('link-player'));
    const createLink = (cookie, body) => http.request('/refs/create', { method: 'POST', cookie, json: body });
    assert.equal((await createLink(player.sessionCookie, { rakeback: 100000, reusable: true, type: 'player' })).status, 400);
    assert.equal((await createLink(player.sessionCookie, { rakeback: 50, reusable: true, type: 'player' })).status, 400);
    assert.equal((await createLink(player.sessionCookie, { rakeback: 0, reusable: true, type: 'agent' })).status, 403);
    const ownLink = await createLink(player.sessionCookie, { rakeback: 0, reusable: true, type: 'player' });
    assert.equal(ownLink.status, 200);

    // An agent can pass on at most its own share.
    await Storage.db.user.update({ role_id: 4, rakeback: 20 }, { where: { id: player.body.id } });
    assert.equal((await createLink(player.sessionCookie, { rakeback: 21, reusable: true, type: 'player' })).status, 400);
    const agentLink = await createLink(player.sessionCookie, { rakeback: 20, reusable: true, type: 'player' });
    assert.equal(agentLink.status, 200);

    // Telegram invites are credited: a player's id or a referral link.
    const invited = await signInTelegram({ id: 880002, first_name: 'Invited' }, String(player.body.id));
    assert.equal(invited.status, 200);
    assert.equal((await userByTelegram(880002)).referrer_id, player.body.id);

    const viaLink = await signInTelegram({ id: 880003, first_name: 'Linked' }, `x${agentLink.body.link.id}`);
    assert.equal(viaLink.status, 200);
    const linkedUser = await userByTelegram(880003);
    assert.equal(linkedUser.referrer_id, player.body.id);
    assert.equal(linkedUser.rakeback, 20);
    assert.equal((await Storage.db.referrerLink.findByPk(agentLink.body.link.id)).activations, 1);

    const noInvite = await signInTelegram({ id: 880004, first_name: 'Nobody' }, 'garbage');
    assert.equal(noInvite.status, 200);
    assert.equal((await userByTelegram(880004)).referrer_id, 1);

    // A one-time link works once, even for sign-ups at the same moment.
    await Storage.db.user.update({ role_id: 1, rakeback: 0 }, { where: { id: player.body.id } });
    const oneTime = await createLink(player.sessionCookie, { rakeback: 0, reusable: false, type: 'player' });
    assert.equal(oneTime.status, 200);
    const raced = await Promise.all([
      signInTelegram({ id: 880010, first_name: 'Racer' }, `x${oneTime.body.link.id}`),
      signInTelegram({ id: 880011, first_name: 'Racer' }, `x${oneTime.body.link.id}`),
      signInTelegram({ id: 880012, first_name: 'Racer' }, `x${oneTime.body.link.id}`),
    ]);
    assert.deepEqual(raced.map((response) => response.status).sort(), [200, 409, 409]);
    assert.equal((await Storage.db.referrerLink.findByPk(oneTime.body.link.id)).activations, 1);
    assert.equal(await Storage.db.user.count({ where: { telegram_id: [880010, 880011, 880012] } }), 1);

    // Names: no "undefined" for a missing last name, and kept up to date.
    const single = await signInTelegram({ id: 880005, first_name: 'Solo' });
    assert.equal(single.body.name, 'Solo');
    await signInTelegram({ id: 880005, first_name: 'Solo', last_name: 'Renamed' });
    assert.equal((await userByTelegram(880005)).name, 'Solo Renamed');

    // TON goes only to the linked wallet.
    const payee = await signUpUser(uniqueEmail('ton-payee'));
    const withdrawTon = (address) => http.request('/transactions/withdraw', {
      method: 'POST',
      cookie: payee.sessionCookie,
      json: { method: 'ton', value: 5, address }
    });
    const noWallet = await withdrawTon('UQEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEE');
    assert.equal(noWallet.status, 409);
    await linkWallet(payee.sessionCookie, 'UQEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEE');
    const otherAddress = await withdrawTon('UQFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF');
    assert.equal(otherAddress.status, 409);
    const linked = await withdrawTon('UQEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEE');
    assert.equal(linked.status, 200);
    assert.equal(linked.body.transaction.reason_data.payout_address, 'UQEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEE');

    // One wallet, one account.
    const second = await signUpUser(uniqueEmail('ton-second'));
    const taken = await http.request('/transactions/wallet/connect', {
      method: 'POST',
      cookie: second.sessionCookie,
      json: { address: 'UQEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEE', chain: 0, publicKey: 'k', walletStateInit: 's' }
    });
    assert.equal(taken.status, 409);
  });

  await runTest('email sign-up can be closed and password guessing is limited per account', async () => {
    const Config = require('../services/Config');
    const signIn = (email, password) => http.request('/auth/sign_in', {
      method: 'POST',
      json: { email, password },
    });

    // Closed (the production default): no account is created.
    const previous = Config.data.auth.emailSignUp;
    Config.data.auth.emailSignUp = false;
    const closedEmail = uniqueEmail('closed-sign-up');
    try {
      const refused = await signUpUser(closedEmail);
      assert.equal(refused.status, 403);
      assert.equal(refused.sessionCookie, '');
      assert.equal(await Storage.db.user.count({ where: { email: closedEmail } }), 0);
    } finally {
      Config.data.auth.emailSignUp = previous;
    }

    // Existing accounts still sign in by password (the admin among them).
    const admin = await signInAdmin();
    assert.equal(admin.status, 200);

    // The same answer whether or not the email is registered.
    const email = uniqueEmail('guessed');
    assert.equal((await signUpUser(email)).status, 200);
    const unknown = await signIn(uniqueEmail('nobody'), 'Password123');
    const wrong = await signIn(email, 'WrongPassword1');
    assert.equal(unknown.status, 401);
    assert.equal(wrong.status, 401);
    assert.equal(unknown.body.error, wrong.body.error);

    // Wrong passwords for one email: after the limit even the right one
    // waits, whatever the address. Other accounts are not affected.
    const limit = Config.data.auth.failedSignInLimit;
    for (let attempt = 1; attempt < limit; attempt += 1) {
      assert.equal((await signIn(email.toUpperCase(), 'WrongPassword1')).status, 401);
    }
    const blocked = await signIn(email, 'Password123');
    assert.equal(blocked.status, 429);
    assert.ok(Number(blocked.headers.get('retry-after')) > 0);
    assert.equal((await signInAdmin()).status, 200);

    // A successful sign-in clears the count.
    const other = uniqueEmail('recovers');
    await signUpUser(other);
    for (let attempt = 1; attempt < limit; attempt += 1) {
      assert.equal((await signIn(other, 'WrongPassword1')).status, 401);
    }
    assert.equal((await signIn(other, 'Password123')).status, 200);
    assert.equal((await signIn(other, 'WrongPassword1')).status, 401);
    assert.equal((await signIn(other, 'Password123')).status, 200);
  });

  await runTest('sign-in routes are rate limited per address', async () => {
    // The suite raises the per-address limit (every test signs up from one
    // address); the limiter itself is checked by the deposit test. Here: it
    // stands in front of every sign-in route.
    const authRouter = require('../routes/auth');
    const limited = authRouter.stack
      .filter((layer) => layer.route && ['/sign_in', '/sign_up', '/telegram'].includes(layer.route.path))
      .map((layer) => layer.route.stack.some((handler) => handler.name === 'rateLimitMiddleware'));
    assert.deepEqual(limited, [true, true, true]);
  });

  await runTest('gift market: deposits are credited once, withdrawals come from deposits or the market', async () => {
    const Config = require('../services/Config');
    const GiftMarket = require('../services/GiftMarket');
    const { sign } = require('@tma.js/init-data-node');
    const admin = await signInAdmin();
    const adminPost = (path, json) => http.request(path, { method: 'POST', cookie: admin.sessionCookie, json });
    const codeOf = (response) => response.body?.details?.find((detail) => detail.path === 'code')?.message;

    // A fake market account: listings per collection, and what was done.
    // SnoopDogg-0 takes TON only: it sets the market floor (deposits), but
    // cannot be bought with Stars (withdrawals).
    const classic = { model: 'Classic', model_document_id: '1001', backdrop_colors: { center: '#363738', edge: '#0e0f0f' } };
    const golden = { model: 'Golden', model_document_id: '1002', backdrop_colors: null };
    const listings = {
      '111': [
        { slug: 'SnoopDogg-0', stars: 450, tonOnly: true, details: classic },
        { slug: 'SnoopDogg-1', stars: 500, details: classic },
        { slug: 'SnoopDogg-2', stars: 520, details: classic },
        { slug: 'SnoopDogg-5', stars: 9500, details: golden },
      ],
      '222': [{ slug: 'SwissWatch-1', stars: 4800, details: { model: 'Classic', model_document_id: '2001' } }],
    };
    // Gifts are priced by their model: a common one with plenty of listings,
    // and a rare one with too few to trust (a deposit waits for a moderator).
    const models = {
      '111': [
        { name: 'Classic', documentId: '1001', listings: 50 },
        { name: 'Golden', documentId: '1002', listings: 2 },
      ],
      '222': [{ name: 'Classic', documentId: '2001', listings: 20 }],
    };
    const modelListings = {
      '1001': [{ slug: 'SnoopDogg-7', stars: 480, tonOnly: true, details: classic }, { slug: 'SnoopDogg-1', stars: 500, details: classic }],
      '1002': [{ slug: 'SnoopDogg-8', stars: 9000, tonOnly: true, details: golden }, { slug: 'SnoopDogg-5', stars: 9500, details: golden }],
      '2001': [{ slug: 'SwissWatch-2', stars: 4900, details: { model: 'Classic', model_document_id: '2001' } }],
    };
    const done = { transfers: [], purchases: [] };
    let purchaseBehaviour = 'ok';
    let received = [];
    const fake = {
      isConfigured: () => true,
      start: async () => {},
      getMe: async () => ({ id: 1, username: 'giftdesk', name: 'Gift desk' }),
      starsBalance: async () => 10000,
      listCollections: async () => [
        { giftId: '111', title: 'Snoop Dogg', onResale: 30000, fromStars: 500 },
        { giftId: '222', title: 'Swiss Watch', onResale: 1300, fromStars: 4800 },
        { giftId: '333', title: 'Lol Pop', onResale: 21000, fromStars: 447 },
      ],
      cheapestListings: async (giftId, _limit, { starsOnly = false, modelDocumentId = null } = {}) => {
        const all = modelDocumentId ? modelListings[modelDocumentId] || [] : listings[giftId] || [];
        const shown = starsOnly ? all.filter((item) => !item.tonOnly) : all;
        return { count: shown.length, listings: shown };
      },
      collectionModels: async (giftId) => models[giftId] || [],
      transferToUser: async (msgId, telegramUserId) => {
        done.transfers.push({ msgId, telegramUserId });
        return { stars: 0 };
      },
      buyForUser: async (slug, telegramUserId, maxStars) => {
        if (purchaseBehaviour === 'timeout') {
          const error = new Error('No answer from Telegram');
          error.payoutMayHaveBeenSent = true;
          throw error;
        }
        const listing = [...Object.values(listings), ...Object.values(modelListings)].flat().find((item) => item.slug === slug);
        assert.ok(listing.stars <= maxStars, 'never pays above the allowed price');
        done.purchases.push({ slug, telegramUserId });
        return { stars: listing.stars };
      },
      listReceivedGifts: async () => received,
    };
    const originalClient = GiftMarket.client;
    GiftMarket.client = fake;

    try {
      // Collections are not edited from the admin page any more.
      assert.equal((await adminPost('/admin/gift-market/collections', { gift_id: '111', enabled: true })).status, 404);

      // A collection on the market (normally added by the catalog sync);
      // its floor is read from the market.
      await GiftMarket.saveCollection({ gift_id: '111', enabled: true, max_stars: 2000 });
      const saved = await http.request('/admin/gift-market', { cookie: admin.sessionCookie });
      assert.equal(saved.status, 200);
      const snoop = saved.body.collections.find((item) => item.gift_id === '111');
      // One switch: accepted on deposit and given out on withdrawal.
      assert.equal(snoop.enabled, true);
      assert.equal(snoop.deposit_enabled, true);
      assert.equal(snoop.withdraw_enabled, true);
      assert.equal(snoop.floor_stars, 450, 'deposits: the cheapest listing of all');
      assert.equal(snoop.buy_stars, 500, 'withdrawals: the cheapest one payable in Stars');
      assert.equal(snoop.deposit_credit, GiftMarket.creditFor(450));
      assert.equal(snoop.withdraw_price, GiftMarket.withdrawPriceFor(500));
      assert.ok(snoop.deposit_credit < snoop.withdraw_price, 'a gift in and out again is never a profit');

      // A Telegram player.
      const telegramId = 990001;
      const signedIn = await http.request('/auth/telegram', {
        method: 'POST',
        json: { tgData: sign({ user: { id: telegramId, first_name: 'Gifter' } }, Config.data.telegram.secret, new Date()) },
      });
      assert.equal(signedIn.status, 200);
      const cookie = extractSessionCookie(signedIn.cookies);
      const player = await Storage.db.user.findOne({ where: { telegram_id: telegramId } });
      const balanceBefore = (await Transactions.getBalanceState(player.id)).balance;
      const gift = (msgId, extra = {}) => ({
        msgId, slug: `SnoopDogg-${msgId}`, giftId: '111', title: 'Snoop Dogg', number: msgId,
        details: { model: 'Classic' }, fromTelegramId: telegramId, receivedAt: new Date(), transferStars: 0, canTransferAt: null,
        ...extra,
      });

      // Deposit: credited once, however often Telegram reports it.
      await GiftMarket.handleIncomingGift(gift(1));
      await GiftMarket.handleIncomingGift(gift(1));
      // The model's cheapest listing, not the collection's.
      const credit = GiftMarket.creditFor(480);
      assert.equal((await Transactions.getBalanceState(player.id)).balance, Number((balanceBefore + credit).toFixed(2)));
      assert.equal(await Storage.db.marketGift.count({ where: { msg_id: 1 } }), 1);

      // A deposit by gift is bet once before it can be withdrawn: the whole
      // balance cannot leave yet, and bets bring the requirement down.
      assert.equal(await Transactions.getWagerRemaining(player.id), credit);
      const fullBalance = (await Transactions.getBalanceState(player.id)).balance;
      const tooMuch = await http.request('/transactions/withdraw', {
        method: 'POST', cookie, json: { method: 'cryptobot', value: fullBalance },
      });
      assert.equal(tooMuch.status, 409);
      assert.equal(codeOf(tooMuch), 'wager_required');
      const withdrawOptions = await http.request('/transactions/withdraw/options', { cookie });
      assert.equal(withdrawOptions.body.wager_remaining, credit);
      await Transactions.decrease(player.id, 1, 'purchase', { reference: 'test:wager:1' }, true);
      assert.equal(await Transactions.getWagerRemaining(player.id), Number((credit - 1).toFixed(2)));
      await Transactions.increase(player.id, 1, 'win', { reference: 'test:wager:1:win' }, true);
      assert.equal(await Transactions.getWagerRemaining(player.id), Number((credit - 1).toFixed(2)), 'a win changes nothing');
      await Transactions.decrease(player.id, 50, 'purchase', { reference: 'test:wager:2' }, true);
      assert.equal(await Transactions.getWagerRemaining(player.id), 0, 'never below zero');
      await Transactions.increase(player.id, 50, 'return', { reference: 'test:wager:2:return' }, true);

      // Held, not credited: an unknown sender, a collection not accepted.
      await GiftMarket.handleIncomingGift(gift(2, { fromTelegramId: 123456789 }));
      await GiftMarket.handleIncomingGift(gift(3, { giftId: '222', slug: 'SwissWatch-9', title: 'Swiss Watch' }));
      // A rare model: its price is easy to push up, so a moderator decides.
      await GiftMarket.handleIncomingGift(gift(4, { details: { model: 'Golden' } }));
      const held = await Storage.db.marketGift.findAll({ where: { status: 'held' }, order: [['msg_id', 'ASC']] });
      assert.deepEqual(held.map((row) => row.hold_reason), ['unknown_sender', 'collection_not_accepted', 'rare_model']);

      // Above the general limit for an automatic credit: a moderator checks it.
      const previousLimit = Config.data.giftMarket.autoCreditMax;
      Config.data.giftMarket.autoCreditMax = 5;
      try {
        await GiftMarket.handleIncomingGift(gift(5));
      } finally {
        Config.data.giftMarket.autoCreditMax = previousLimit;
      }
      assert.equal((await Storage.db.marketGift.findOne({ where: { msg_id: 5 } })).hold_reason, 'above_cap');
      assert.equal((await Transactions.getBalanceState(player.id)).balance, Number((balanceBefore + credit).toFixed(2)));

      // An admin credits the held Swiss Watch to its sender anyway.
      const credited = await adminPost('/admin/gift-market/gifts/credit', { id: held[1].id });
      assert.equal(credited.status, 200);
      assert.equal((await Storage.db.marketGift.findByPk(held[1].id)).status, 'credited');
      const unknownSender = await adminPost('/admin/gift-market/gifts/credit', { id: held[0].id });
      assert.equal(unknownSender.status, 409);

      // The deposit screen, with the gifts on the player's profile priced as
      // a deposit would be.
      const TelegramPayments = require('../services/TelegramPayments');
      const originalCallBotApi = TelegramPayments.callBotApi;
      const profileGift = (number, giftId, baseName, model) => ({
        type: 'unique',
        gift: {
          gift_id: giftId, base_name: baseName, name: `${baseName.replace(' ', '')}-${number}`, number,
          model: { name: model, sticker: { thumbnail: { file_id: `file-${model}`, file_unique_id: `uniq-${model}` } } },
          backdrop: { name: 'Black', colors: { center_color: 0x363738, edge_color: 0x0e0f0f } },
        },
      });
      TelegramPayments.callBotApi = async (method, payload) => {
        assert.equal(method, 'getUserGifts');
        assert.equal(payload.user_id, telegramId);
        return {
          gifts: [
            profileGift(11, '111', 'Snoop Dogg', 'Classic'),
            profileGift(12, '111', 'Snoop Dogg', 'Golden'),
            profileGift(13, '222', 'Swiss Watch', 'Classic'),
            { type: 'regular', gift: { id: 'x' } },
          ],
        };
      };
      // The quick answer shows the tab; the player's gifts come separately.
      const depositInfo = await http.request('/transactions/deposit/gift', { cookie });
      assert.deepEqual(depositInfo.body, { available: true, account: 'giftdesk', collections_count: 1 });
      let playerGifts;
      try {
        playerGifts = await http.request('/transactions/deposit/gift/mine', { cookie });
      } finally {
        TelegramPayments.callBotApi = originalCallBotApi;
      }
      assert.equal(playerGifts.body.gifts_visible, true);
      const byTitle = Object.fromEntries(playerGifts.body.gifts.map((item) => [item.title, item]));
      assert.deepEqual(Object.keys(byTitle).sort(), ['Snoop Dogg #11', 'Snoop Dogg #12', 'Swiss Watch #13']);
      assert.equal(byTitle['Snoop Dogg #11'].status, 'accepted');
      assert.equal(byTitle['Snoop Dogg #11'].credit, GiftMarket.creditFor(480));
      assert.equal(byTitle['Snoop Dogg #12'].status, 'review');
      assert.equal(byTitle['Snoop Dogg #12'].estimate, GiftMarket.creditFor(9000));
      assert.equal(byTitle['Swiss Watch #13'].status, 'not_accepted');

      // Pictures: the model's preview on its backdrop. Only pictures the
      // server listed itself can be fetched through it.
      assert.equal(byTitle['Snoop Dogg #11'].image, 'media/gifts/model-uniq-Classic');
      assert.deepEqual(byTitle['Snoop Dogg #11'].backdrop_colors, { center: '#363738', edge: '#0e0f0f' });
      const originalDownloadFile = TelegramPayments.downloadFile;
      TelegramPayments.callBotApi = async (method, payload) => {
        assert.equal(method, 'getFile');
        assert.equal(payload.file_id, 'file-Classic');
        return { file_path: 'thumbnails/classic.webp' };
      };
      TelegramPayments.downloadFile = async () => ({ buffer: Buffer.from('webp-bytes'), contentType: 'image/webp' });
      try {
        const picture = await http.request('/media/gifts/model-uniq-Classic');
        assert.equal(picture.status, 200);
        assert.equal(picture.headers.get('content-type'), 'image/webp');
        assert.equal((await http.request('/media/gifts/model-uniq-NotListed')).status, 404);
      } finally {
        TelegramPayments.callBotApi = originalCallBotApi;
        TelegramPayments.downloadFile = originalDownloadFile;
      }

      // Withdrawal, step one: the open collections with their price "from"
      // (the cheapest Stars listing plus the markup) and a picture.
      const options = await http.request('/transactions/withdraw/options', { cookie });
      const marketCollections = options.body.methods.gift.market_collections;
      assert.equal(options.body.methods.gift.available, true);
      assert.deepEqual(marketCollections.map((item) => [item.id, item.name, item.price_from, item.image]), [
        ['market-111', 'Snoop Dogg', GiftMarket.withdrawPriceFor(500), 'media/gifts/collection-111'],
      ]);

      // Step two: one offer per model, with its picture (read when asked
      // for) and backdrop.
      const modelsResponse = await http.request('/transactions/withdraw/market-gifts?collection=market-111', { cookie });
      assert.equal(modelsResponse.status, 200);
      const offers = modelsResponse.body.gifts;
      // Golden (9500 Stars) is above the collection's 2000 cap: not offered.
      assert.deepEqual(offers.map((item) => [item.id, item.model, item.price]), [
        ['market-111-m1001', 'Classic', GiftMarket.withdrawPriceFor(500)],
      ]);
      assert.equal(offers[0].image, 'media/gifts/listing-SnoopDogg-1');
      assert.deepEqual(offers[0].backdrop_colors, classic.backdrop_colors);
      // Only a listing this server offered can be pictured through it.
      TelegramPayments.callBotApi = async (method, payload) => {
        assert.equal(method === 'getUniqueGift' ? payload.name : payload.file_id, method === 'getUniqueGift' ? 'SnoopDogg-1' : 'file-Classic');
        return method === 'getUniqueGift'
          ? { model: { sticker: { thumbnail: { file_id: 'file-Classic', file_unique_id: 'uniq-Classic' } } } }
          : { file_path: 'thumbnails/classic.webp' };
      };
      TelegramPayments.downloadFile = async () => ({ buffer: Buffer.from('webp-bytes'), contentType: 'image/webp' });
      try {
        assert.equal((await http.request('/media/gifts/listing-SnoopDogg-1')).status, 200);
        assert.equal((await http.request('/media/gifts/listing-SnoopDogg-999')).status, 404);
      } finally {
        TelegramPayments.callBotApi = originalCallBotApi;
        TelegramPayments.downloadFile = originalDownloadFile;
      }

      const requestGift = async () => {
        const response = await http.request('/transactions/withdraw', {
          method: 'POST', cookie, json: { method: 'gift', giftId: 'market-111-m1001' },
        });
        assert.equal(response.status, 200);
        assert.equal(response.body.transaction.reason_data.market_max_stars, 525);
        assert.equal(response.body.transaction.reason_data.market_model, 'Classic');
        return response.body.transaction.id;
      };
      const approve = (id) => adminPost('/admin/transactions/execute', { id });

      // The first comes from the deposited Snoop Dogg; nothing is bought.
      const first = await requestGift();
      const firstApproved = await approve(first);
      assert.equal(firstApproved.status, 200);
      assert.equal(firstApproved.body.transaction.reason_data.payout_source, 'stock');
      assert.deepEqual(done.transfers, [{ msgId: 1, telegramUserId: telegramId }]);
      assert.equal((await Storage.db.marketGift.findOne({ where: { msg_id: 1 } })).status, 'sent');

      // The next is bought on the market, the cheapest listing first.
      const second = await requestGift();
      const secondApproved = await approve(second);
      assert.equal(secondApproved.body.transaction.reason_data.payout_source, 'market');
      assert.deepEqual(done.purchases, [{ slug: 'SnoopDogg-1', telegramUserId: telegramId }]);

      // The market went up beyond the tolerance: refused, back to pending,
      // and a rejection returns the money.
      const third = await requestGift();
      modelListings['1001'] = [{ slug: 'SnoopDogg-3', stars: 600, details: classic }];
      const refused = await approve(third);
      assert.equal(refused.status, 409);
      assert.equal(codeOf(refused), 'market_price_changed');
      const beforeReject = (await Transactions.getBalanceState(player.id)).balance;
      assert.equal((await adminPost('/admin/transactions/reject', { id: third })).status, 200);
      assert.ok((await Transactions.getBalanceState(player.id)).balance > beforeReject);

      // A purchase with no answer is never tried again automatically.
      modelListings['1001'] = [{ slug: 'SnoopDogg-4', stars: 500, details: classic }];
      const fourth = await requestGift();
      purchaseBehaviour = 'timeout';
      const uncertain = await approve(fourth);
      assert.equal(uncertain.status, 409);
      assert.equal(codeOf(uncertain), 'payout_uncertain');
      assert.equal((await adminPost('/admin/transactions/reject', { id: fourth })).status, 409);
      purchaseBehaviour = 'ok';

      // Start-up: gifts that came while the server was down are credited;
      // what the account held before the market started is not.
      const since = new Date(Date.now() - 60_000);
      await Storage.db.appState.upsert({ key: 'gift_market.since', value: { at: since.toISOString() } });
      received = [
        gift(10, { receivedAt: new Date() }),
        gift(11, { receivedAt: new Date(since.getTime() - 3_600_000) }),
      ];
      const beforeReconcile = (await Transactions.getBalanceState(player.id)).balance;
      await GiftMarket.reconcile();
      assert.equal((await Storage.db.marketGift.findOne({ where: { msg_id: 10 } })).status, 'credited');
      assert.equal(await Storage.db.marketGift.count({ where: { msg_id: 11 } }), 0);
      // Priced by its model, as every deposit.
      assert.equal((await Transactions.getBalanceState(player.id)).balance, Number((beforeReconcile + GiftMarket.creditFor(480)).toFixed(2)));
      // Deposited gifts no longer on the account are marked gone.
      assert.equal((await Storage.db.marketGift.findOne({ where: { msg_id: 3 } })).status, 'gone');

      // All collections on the market: missing ones are added, open both
      // ways; one an admin closed stays closed.
      await GiftMarket.syncCatalog();
      const lolPop = await Storage.db.marketCollection.findOne({ where: { gift_id: '333' } });
      assert.equal(lolPop.deposit_enabled && lolPop.withdraw_enabled, true);
      const swiss = await Storage.db.marketCollection.findOne({ where: { gift_id: '222' } });
      assert.equal(swiss.deposit_enabled || swiss.withdraw_enabled, false);

      // Gift deposits count in the traffic report.
      const report = await require('../services/TrafficStats').getReport({ days: 1 });
      assert.ok(report.total.deposited >= credit);
    } finally {
      GiftMarket.client = originalClient;
    }
  });

  await runTest('traffic source tags are stored on sign-up and reported per source', async () => {
    const Config = require('../services/Config');
    const { sign } = require('@tma.js/init-data-node');
    const signInTelegram = (user, startParam) => http.request('/auth/telegram', {
      method: 'POST',
      json: { tgData: sign({ user, start_param: startParam }, Config.data.telegram.secret, new Date()) }
    });
    const userByTelegram = (telegramId) => Storage.db.user.findOne({ where: { telegram_id: telegramId } });

    const inviter = await signUpUser(uniqueEmail('traffic-inviter'));

    // A bare tag, a tag with an invite, a tag of digits (needs "_"), an
    // invite alone, and something that is not a tag at all.
    assert.equal((await signInTelegram({ id: 890001, first_name: 'Ad' }, 'TgAds-Nov')).status, 200);
    assert.equal((await signInTelegram({ id: 890002, first_name: 'Ad2' }, 'tgads-nov')).status, 200);
    assert.equal((await signInTelegram({ id: 890003, first_name: 'Blog' }, `${inviter.body.id}_blog_1`)).status, 200);
    assert.equal((await signInTelegram({ id: 890004, first_name: 'Digits' }, '_2026')).status, 200);
    assert.equal((await signInTelegram({ id: 890005, first_name: 'Invite' }, String(inviter.body.id))).status, 200);
    assert.equal((await signInTelegram({ id: 890006, first_name: 'Junk' }, 'not a tag!')).status, 200);

    const adUser = await userByTelegram(890001);
    assert.equal(adUser.source, 'tgads-nov', 'stored in lower case');
    assert.equal(adUser.referrer_id, 1);
    const blogUser = await userByTelegram(890003);
    assert.equal(blogUser.source, 'blog_1');
    assert.equal(blogUser.referrer_id, inviter.body.id, 'the invite still counts');
    assert.equal((await userByTelegram(890004)).source, '2026');
    const invitedUser = await userByTelegram(890005);
    assert.equal(invitedUser.source, null);
    assert.equal(invitedUser.referrer_id, inviter.body.id);
    assert.equal((await userByTelegram(890006)).source, null);

    // The tag is taken at sign-up only: a later visit does not change it.
    assert.equal((await signInTelegram({ id: 890001, first_name: 'Ad' }, 'other')).status, 200);
    assert.equal((await userByTelegram(890001)).source, 'tgads-nov');

    // One of the two ad players deposits, plays and withdraws.
    await Transactions.increase(adUser.id, 25, 'deposit', {}, true);
    await Transactions.increase(adUser.id, 15, 'deposit_cryptobot', {}, true);
    await Transactions.decrease(adUser.id, 10, 'purchase', {}, true);
    await Transactions.increase(adUser.id, 4, 'win', {}, true);
    await Transactions.decrease(adUser.id, 6, 'withdraw', { status: 'completed' }, true);
    // A pending deposit and a pending withdrawal are not money yet.
    await Transactions.increase(adUser.id, 100, 'deposit', {}, false);

    const denied = await http.request('/admin/traffic-stats', { cookie: inviter.sessionCookie });
    assert.equal(denied.status, 403);

    const admin = await signInAdmin();
    const response = await http.request('/admin/traffic-stats?days=1', { cookie: admin.sessionCookie });
    assert.equal(response.status, 200);

    const bySource = new Map(response.body.sources.map((row) => [row.source, row]));
    const ads = bySource.get('tgads-nov');
    assert.equal(ads.signups, 2);
    assert.equal(ads.players, 1);
    assert.equal(ads.depositors, 1);
    assert.equal(ads.deposit_percent, 50);
    assert.equal(ads.deposits, 2);
    assert.equal(ads.deposited, 40);
    assert.equal(ads.average_deposit_per_depositor, 40);
    assert.equal(ads.deposited_per_signup, 20);
    assert.equal(ads.withdrawn, 6);
    assert.equal(ads.net_deposits, 34);
    assert.equal(ads.wagered, 10);
    assert.equal(ads.game_revenue, 6);
    const depositedInOrder = response.body.sources.map((row) => row.deposited);
    assert.deepEqual(depositedInOrder, [...depositedInOrder].sort((a, b) => b - a), 'sorted by deposits');

    assert.equal(bySource.get('blog_1').signups, 1);
    assert.equal(bySource.get('2026').signups, 1);
    assert.ok(bySource.get('(referral)').signups >= 1);
    assert.ok(bySource.get('(none)').signups >= 1);
    assert.equal(
      response.body.total.signups,
      response.body.sources.reduce((total, row) => total + row.signups, 0)
    );
    assert.ok(response.body.total.deposited >= 40);
  });

  await runTest('ad link details are stored and conversions are reported to AdsGram once', async () => {
    const Config = require('../services/Config');
    const AdConversions = require('../services/AdConversions');
    const { sign } = require('@tma.js/init-data-node');
    const signInTelegram = (user, startParam) => http.request('/auth/telegram', {
      method: 'POST',
      json: { tgData: sign({ user, start_param: startParam }, Config.data.telegram.secret, new Date()) }
    });
    const userByTelegram = (telegramId) => Storage.db.user.findOne({ where: { telegram_id: telegramId } });

    // The full link, one without banner and publisher, one whose campaign is
    // not a number, a plain tag, and another network's tag with a campaign.
    assert.equal((await signInTelegram({ id: 891001, first_name: 'Full' }, 'AdsGram-A__80699_1201_4410')).status, 200);
    assert.equal((await signInTelegram({ id: 891002, first_name: 'Short' }, 'adsgram-a__80699')).status, 200);
    assert.equal((await signInTelegram({ id: 891003, first_name: 'Raw' }, 'adsgram-a__campaign_1_2')).status, 200);
    assert.equal((await signInTelegram({ id: 891004, first_name: 'Plain' }, 'adsgram-a')).status, 200);
    assert.equal((await signInTelegram({ id: 891005, first_name: 'Other' }, 'othernet__77_1_2')).status, 200);

    const full = await userByTelegram(891001);
    assert.equal(full.source, 'adsgram-a', 'the source is the part before "__"');
    assert.equal(full.ad_campaign_id, '80699');
    assert.equal(full.ad_banner_id, '1201');
    assert.equal(full.ad_publisher_id, '4410');
    const short = await userByTelegram(891002);
    assert.equal(short.source, 'adsgram-a');
    assert.equal(short.ad_campaign_id, '80699');
    assert.equal(short.ad_banner_id, null);
    assert.equal(short.ad_publisher_id, null);
    const raw = await userByTelegram(891003);
    assert.equal(raw.source, 'adsgram-a');
    assert.equal(raw.ad_campaign_id, null);
    assert.equal((await userByTelegram(891004)).ad_campaign_id, null);
    const other = await userByTelegram(891005);
    assert.equal(other.source, 'othernet');
    assert.equal(other.ad_campaign_id, '77');

    const previous = { ...Config.data.adsgram };
    const originalRequest = AdConversions.request;
    const calls = [];
    let failing = false;
    AdConversions.request = async (call) => {
      calls.push(`${call.telegramId}:${call.campaignId}:${call.goal}`);
      return failing ? 500 : 200;
    };
    const mine = () => calls.filter((call) => call.startsWith('89100'));

    try {
      // Without the token nothing is sent.
      Config.data.adsgram.token = '';
      assert.equal(await AdConversions.tick(), 0);
      assert.deepEqual(mine(), []);

      // Sign-ups of the two players with a campaign; the other network's
      // player and the ones without a campaign are not AdsGram's.
      Config.data.adsgram.token = 'test-token';
      await AdConversions.tick();
      assert.deepEqual(mine(), ['891001:80699:1', '891002:80699:1']);

      // Sent once.
      await AdConversions.tick();
      assert.equal(mine().length, 2);

      // A round played is goal 2: a demo round for one player, a real bet
      // for the other. Other events of the game do not count.
      await Storage.db.analyticsEvent.create({ user_id: full.id, name: 'mode_switch', source: 'crash', props: {} });
      await AdConversions.tick();
      assert.equal(mine().length, 2);
      await Storage.db.analyticsEvent.create({ user_id: full.id, name: 'demo_round', source: 'crash', props: {} });
      await Transactions.increase(short.id, 3, 'task', {}, true);
      await Transactions.decrease(short.id, 1, 'purchase', {}, true);
      await AdConversions.tick();
      assert.deepEqual(mine().slice(2), ['891001:80699:2', '891002:80699:2']);

      // A pending deposit is not a deposit, nor is a task reward; an executed
      // deposit is goal 3. Here the request fails: it is kept for later and
      // not counted as sent...
      await Transactions.increase(full.id, 50, 'deposit', {}, false);
      await AdConversions.tick();
      assert.equal(mine().length, 4);
      failing = true;
      await Transactions.increase(full.id, 20, 'deposit_chain', {}, true);
      await AdConversions.tick();
      assert.deepEqual(mine().slice(4), ['891001:80699:3']);
      const [[failed]] = await Storage.db.sequelize.query(
        'SELECT "attempts", "sent_at", "last_error" FROM "ad_conversions" WHERE "user_id" = :id AND "goal" = 3',
        { replacements: { id: full.id } }
      );
      assert.equal(failed.attempts, 1);
      assert.equal(failed.sent_at, null);
      assert.equal(failed.last_error, 'HTTP 500');

      // ...not at once, but after the pause.
      failing = false;
      await AdConversions.tick();
      assert.equal(mine().length, 5);
      await Storage.db.sequelize.query(
        `UPDATE "ad_conversions" SET "updated_at" = now() - interval '1 hour' WHERE "user_id" = :id AND "goal" = 3`,
        { replacements: { id: full.id } }
      );
      await AdConversions.tick();
      assert.deepEqual(mine().slice(5), ['891001:80699:3']);

      // Three goals and no more, however many rounds and deposits follow.
      await Storage.db.analyticsEvent.create({ user_id: full.id, name: 'demo_round', source: 'crash', props: {} });
      await Transactions.increase(full.id, 5, 'deposit', {}, true);
      await AdConversions.tick();
      assert.equal(mine().length, 6);
    } finally {
      AdConversions.request = originalRequest;
      Object.assign(Config.data.adsgram, previous);
    }
  });

  await runTest('the bot answers /start with the 18+ warning and documents', async () => {
    const Config = require('../services/Config');
    const previousUrl = Config.data.publicAppUrl;
    const originalCall = TelegramPayments.callBotApi;
    const sent = [];
    TelegramPayments.callBotApi = async (method, payload) => { sent.push({ method, payload }); return {}; };
    Config.data.publicAppUrl = 'https://app.example.com/';

    try {
      await TelegramPayments.handleUpdate({ message: { text: '/start', chat: { id: 42, type: 'private' }, from: { id: 42, language_code: 'ru' } } });
      await TelegramPayments.handleUpdate({ message: { text: '/start abc', chat: { id: 43, type: 'private' }, from: { id: 43, language_code: 'de' } } });
      await TelegramPayments.handleUpdate({ message: { text: 'hello', chat: { id: 44, type: 'private' }, from: { id: 44 } } });
      await TelegramPayments.handleUpdate({ message: { text: '/start', chat: { id: -5, type: 'group' }, from: { id: 45 } } });

      assert.equal(sent.length, 2, 'only /start in a private chat');
      const [ru, en] = sent;
      assert.equal(ru.method, 'sendMessage');
      assert.equal(ru.payload.chat_id, 42);
      assert.match(ru.payload.text, /18/);
      assert.match(ru.payload.text, /Добро пожаловать в Podarix/);
      assert.match(ru.payload.text, /https:\/\/app\.example\.com\/legal\/terms\.html/);
      assert.match(ru.payload.text, /https:\/\/app\.example\.com\/legal\/privacy\.html/);
      assert.equal(ru.payload.reply_markup.inline_keyboard[0][0].web_app.url, 'https://app.example.com/');
      assert.match(en.payload.text, /For adults 18\+ only/);
      assert.match(en.payload.text, /Welcome to Podarix/);

      // Without an https address there is no button, the warning still goes out.
      sent.length = 0;
      Config.data.publicAppUrl = '';
      await TelegramPayments.handleUpdate({ message: { text: '/start', chat: { id: 46, type: 'private' }, from: { id: 46 } } });
      assert.equal(sent.length, 1);
      assert.equal(sent[0].payload.reply_markup, undefined);
    } finally {
      TelegramPayments.callBotApi = originalCall;
      Config.data.publicAppUrl = previousUrl;
    }
  });

  await runTest('the bot and the profile speak Ukrainian and Uzbek', async () => {
    const BotWelcome = require('../services/BotWelcome');
    const Notifier = require('../services/Notifier');

    // Own language where we have it, Russian for the neighbours and when
    // unknown, English for everybody else.
    assert.match(BotWelcome.buildWelcome('uk').text, /Ласкаво просимо до Podarix/);
    assert.match(BotWelcome.buildWelcome('uz').text, /Podarixga xush kelibsiz/);
    assert.match(BotWelcome.buildWelcome('kk').text, /Добро пожаловать/);
    assert.match(BotWelcome.buildWelcome(undefined).text, /Добро пожаловать/);
    assert.match(BotWelcome.buildWelcome('pt-br').text, /Welcome to Podarix/);
    assert.deepEqual(['uk', 'uz-UZ', 'kk', 'hi'].map(Notifier.languageFor), ['uk', 'uz', 'ru', 'en']);

    // Every message exists in every language and fills in its values.
    const params = {
      added: 2, tickets: 5, total: 40, prize: 'Test <Prize>', winner: 'Ann', drawAt: new Date('2026-12-06T17:00:00Z'),
      amount: 12.5, usdt: '12.5', balance: 3, gift: 'Plush Pepe', stars: 0,
    };
    for (const [key, byLanguage] of Object.entries(Notifier.MESSAGES)) {
      for (const language of Notifier.LANGUAGES) {
        const text = byLanguage[language]?.(params);
        assert.ok(text && !/undefined|NaN|\[object/.test(text), `${key} in ${language}: ${text}`);
      }
    }
    assert.match(Notifier.MESSAGES.raffle_ticket.uk(params), /\+2 квитки.*Test &lt;Prize&gt;[\s\S]*5 квитків[\s\S]*у неділю о 19:00 за Києвом/);
    assert.match(Notifier.MESSAGES.raffle_ticket.uz(params), /\+2 ta chipta[\s\S]*yakshanba kuni soat 22:00 da/);

    // The profile accepts the new languages.
    const player = await signUpUser(uniqueEmail('language-uz'));
    for (const language of ['uz', 'uk']) {
      const saved = await http.request('/auth/language', { method: 'POST', cookie: player.sessionCookie, json: { language } });
      assert.equal(saved.status, 200);
    }
    const stored = await Storage.db.user.findByPk(player.body.id);
    assert.equal(stored.language, 'uk');
  });

  await runTest('moderators list withdrawals by status', async () => {
    const admin = await signInAdmin();
    const player = await signUpUser(uniqueEmail('withdraw-list'));
    await linkWallet(player.sessionCookie, `UQ${String(player.body.id).padStart(46, 'L')}`);
    const created = await http.request('/transactions/withdraw', {
      method: 'POST',
      cookie: player.sessionCookie,
      json: { method: 'ton', value: 7 }
    });
    assert.equal(created.status, 200);

    const pending = await http.request('/admin/withdrawals?status=pending', { cookie: admin.sessionCookie });
    assert.equal(pending.status, 200);
    const item = pending.body.items.find((row) => row.id === created.body.transaction.id);
    assert.ok(item);
    assert.equal(item.status, 'pending');
    assert.equal(item.amount, 7);
    assert.equal(item.method, 'ton');
    assert.equal(item.user.id, player.body.id);
    assert.ok(pending.body.counts.pending >= 1);

    const rejected = await http.request('/admin/withdrawals?status=rejected', { cookie: admin.sessionCookie });
    assert.equal(rejected.body.items.some((row) => row.id === item.id), false);

    const denied = await http.request('/admin/withdrawals', { cookie: player.sessionCookie });
    assert.equal(denied.status, 403);
  });

  await runTest('an open session picks up a @username set in Telegram later', async () => {
    const { sign } = require('@tma.js/init-data-node');
    const Config = require('../services/Config');
    const tgData = (user) => sign({ user }, Config.data.telegram.secret, new Date());
    const telegramId = 990777;

    // Signed in without a username.
    const signedIn = await http.request('/auth/telegram', {
      method: 'POST', json: { tgData: tgData({ id: telegramId, first_name: 'Late' }) },
    });
    assert.equal(signedIn.status, 200);
    const cookie = extractSessionCookie(signedIn.cookies);
    const user = () => Storage.db.user.findOne({ where: { telegram_id: telegramId } });
    assert.equal((await user()).telegram_username, null);

    // The app is opened again with the same session: the profile is refreshed.
    const refreshed = await http.request('/auth/telegram/profile', {
      method: 'POST', cookie, json: { tgData: tgData({ id: telegramId, first_name: 'Late', username: 'late_user' }) },
    });
    assert.equal(refreshed.status, 200);
    assert.equal(refreshed.body.updated, true);
    assert.equal((await user()).telegram_username, 'late_user');

    // Nothing new: nothing written.
    const again = await http.request('/auth/telegram/profile', {
      method: 'POST', cookie, json: { tgData: tgData({ id: telegramId, first_name: 'Late', username: 'late_user' }) },
    });
    assert.equal(again.body.updated, false);

    // Another Telegram account's data does not touch this one.
    const other = await http.request('/auth/telegram/profile', {
      method: 'POST', cookie, json: { tgData: tgData({ id: telegramId + 1, first_name: 'Other', username: 'other_user' }) },
    });
    assert.equal(other.body.updated, false);
    assert.equal((await user()).telegram_username, 'late_user');

    // Forged data and no session are refused.
    const forged = await http.request('/auth/telegram/profile', {
      method: 'POST', cookie, json: { tgData: 'user=%7B%22id%22%3A990777%7D&hash=bad' },
    });
    assert.equal(forged.status, 401);
    const anonymous = await http.request('/auth/telegram/profile', {
      method: 'POST', json: { tgData: tgData({ id: telegramId, first_name: 'Late' }) },
    });
    assert.equal(anonymous.status, 401);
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
