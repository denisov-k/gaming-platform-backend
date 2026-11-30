// Stars through Fragment Stars API (provider "fragment-stars-api"), paid
// from a separate payment wallet whose seed the service gets:
//
//   quote   prices from /api/v1/prices, checked (fee, price per Star in
//           dollars, per-order limit); nothing is reserved at the service
//   pay     1. priced again: refused if it rose by more than the buffer
//           2. the service must find the same wallet in the seed
//           3. the treasury tops the payment wallet up to what the order
//              needs (USDT or GRAM, plus a float of GRAM for gas and the
//              service's fee); we wait until it arrives
//           4. the purchase is queued; we follow it until it ends
//           5. a minute later, what is left (beyond the GRAM float) goes
//              back to the treasury
//
// The treasury's own words never leave our server: only the payment
// wallet's seed is sent, and it holds little more than one order.
const { Address, internal, toNano } = require('@ton/core');

const Audit = require('../Audit');
const AppError = require('../HttpError');
const TonTreasury = require('../TonTreasury');
const jetton = require('../TonTreasury/jetton');
const { StarsApiClient, StarsApiError } = require('./starsApiClient');

const PROVIDER = 'fragment-stars-api';
// How long a quote may be paid: the price is checked again when paying.
const QUOTE_TTL_MS = 5 * 60_000;
const FUNDING_WAIT_MS = 150_000;
const PURCHASE_WAIT_MS = 90_000;
const SWEEP_DELAY_MS = 60_000;
// GRAM the treasury needs beyond what it sends: its own gas.
const TREASURY_GAS = 0.03;

const ceilTo = (value, digits) => Math.ceil(Number(value) * 10 ** digits - 1e-9) / 10 ** digits;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function api(svc) {
  return svc.settings().starsApi;
}

function isUsdt(svc) {
  return api(svc).paymentMethod === 'usdt_ton';
}

// The wallets, on the network. Overridable in tests (svc.wallets).
function networkWallets(svc) {
  const master = () => require('../Config').data.ton.usdtMaster;
  return {
    async treasury() {
      return TonTreasury.open();
    },
    async payer() {
      return TonTreasury.fromMnemonic(api(svc).walletMnemonic, api(svc).walletVersion);
    },
    // { gram, usdt } of any address (usdt null without a USDT master).
    async balances(address) {
      const client = TonTreasury.client();
      const owner = Address.parse(address);
      const gram = Number(await TonTreasury.withRetry(() => client.getBalance(owner))) / 1e9;
      const usdtMaster = master();
      const usdt = usdtMaster ? jetton.fromUnits(await TonTreasury.withRetry(() => jetton.balanceUnits(client, usdtMaster, address))) : null;
      return { gram, usdt };
    },
    // Sends [{ asset: 'GRAM' | 'USDT', to, amount }] from 'treasury' or
    // 'payer' in one signed message.
    async send(from, transfers) {
      const owner = from === 'treasury' ? await this.treasury() : await this.payer();
      const client = TonTreasury.client();
      const ownAddress = owner.wallet.address.toString();
      const messages = [];
      for (const transfer of transfers) {
        if (transfer.asset === 'USDT') {
          const jettonWallet = await TonTreasury.withRetry(() => jetton.walletAddress(client, master(), ownAddress));
          messages.push(jetton.transferMessage({ jettonWallet, units: jetton.toUnits(transfer.amount), to: transfer.to, responseTo: ownAddress }));
        } else {
          messages.push(internal({ to: Address.parse(transfer.to), value: toNano(Number(transfer.amount).toFixed(9)), bounce: false }));
        }
      }
      return TonTreasury.send(owner, messages);
    },
  };
}

function client(svc) {
  if (!svc.starsApiClient) svc.starsApiClient = new StarsApiClient({ baseUrl: api(svc).baseUrl });
  return svc.starsApiClient;
}

function wallets(svc) {
  if (!svc.wallets) svc.wallets = networkWallets(svc);
  return svc.wallets;
}

// Why this provider cannot be used now, or null.
async function blocker(svc) {
  const settings = api(svc);
  if (!String(settings.walletMnemonic || '').trim()) return 'No payment wallet (STARS_PAYMENT_WALLET_MNEMONIC)';
  if (!['usdt_ton', 'ton'].includes(settings.paymentMethod)) return 'FRAGMENT_STARS_API_PAYMENT must be usdt_ton or ton';
  if (isUsdt(svc) && !require('../Config').data.ton.usdtMaster) return 'No USDT on this network (TON_USDT_MASTER)';
  // The treasury's words must never be sent anywhere.
  const sameWords = String(settings.walletMnemonic).trim().split(/\s+/).join(' ') === String(require('../Config').data.ton.mnemonic || '').trim().split(/\s+/).join(' ');
  if (sameWords) return 'The payment wallet must have its own words, not the treasury\'s';
  return null;
}

function failWith(message, code) {
  throw new StarsApiError(code, message);
}

// The checks of a price; returns the amounts of an order of `stars`.
function priced(svc, stars, prices) {
  const s = svc.settings();
  const feePercent = prices.commission * 100;
  if (feePercent > s.maxFeePercent + 1e-9) failWith(`A fee of ${feePercent}% is above ${s.maxFeePercent}%`, 'UNTRUSTED_PRICE');
  // USDT per Star is the dollar price; GRAM's price follows from the two.
  const perStarUsd = prices.usdtPerStar * (1 + prices.commission);
  if (s.maxUsdPerStar && perStarUsd > s.maxUsdPerStar) {
    failWith(`${perStarUsd.toFixed(4)} $ per Star is above ${s.maxUsdPerStar} $`, 'UNTRUSTED_PRICE');
  }
  const baseTon = stars * prices.tonPerStar;
  const commissionTon = baseTon * prices.commission;
  // What the order is worth in GRAM, for the per-order and daily limits.
  const tonEquivalent = baseTon + commissionTon;
  if (tonEquivalent > s.maxTonPerOrder) failWith(`${tonEquivalent.toFixed(3)} GRAM is above the limit of ${s.maxTonPerOrder} per order`, 'UNTRUSTED_PRICE');
  return {
    method: api(svc).paymentMethod,
    ton_per_star: prices.tonPerStar,
    usdt_per_star: prices.usdtPerStar,
    commission: prices.commission,
    fee_percent: Math.round(feePercent * 100) / 100,
    base_ton: baseTon,
    base_usdt: isUsdt(svc) ? ceilTo(stars * prices.usdtPerStar, 6) : null,
    commission_ton: commissionTon,
    ton_equivalent: tonEquivalent,
  };
}

async function quote(svc, row) {
  const prices = await client(svc).prices();
  const payment = priced(svc, row.stars, prices);
  await row.update({
    provider: PROVIDER,
    ton_cost: payment.ton_equivalent.toFixed(9),
    usdt_cost: payment.base_usdt,
    valid_until: new Date(Date.now() + QUOTE_TTL_MS),
    payment,
  });
  return row;
}

// What the payment wallet must hold for `row` at `prices`.
function targets(svc, row, prices) {
  const settings = api(svc);
  const buffer = 1 + settings.bufferPercent / 100;
  const usdtPerStar = Math.max(prices.usdtPerStar, row.payment.usdt_per_star);
  const tonPerStar = Math.max(prices.tonPerStar, row.payment.ton_per_star);
  const commissionTon = row.stars * tonPerStar * prices.commission;
  if (isUsdt(svc)) {
    return { usdt: ceilTo(row.stars * usdtPerStar * buffer, 6), gram: ceilTo(settings.gramFloat + commissionTon, 9) };
  }
  return { usdt: 0, gram: ceilTo(settings.gramFloat + (row.stars * tonPerStar + commissionTon) * buffer, 9) };
}

async function waitForFunds(svc, address, need) {
  const deadline = Date.now() + (svc.fundingWaitMs ?? FUNDING_WAIT_MS);
  for (;;) {
    const have = await wallets(svc).balances(address).catch(() => null);
    if (have && have.gram >= need.gram - 1e-9 && (need.usdt <= 0 || (have.usdt ?? 0) >= need.usdt - 1e-9)) return have;
    if (Date.now() > deadline) return null;
    await sleep(svc.pollMs ?? 4000);
  }
}

// Step 2, after the row was locked as "paying". Throws AppError for the
// caller; the row records the outcome.
async function pay(svc, row, adminId) {
  const settings = api(svc);
  const fail = async (message, code, status = 'failed') => {
    await row.update({ status, error: `${code}: ${message}` });
    Audit.log('stars_treasury.pay_failed', null, { id: row.id, provider: PROVIDER, code, status, error: message });
    throw AppError.conflict(
      status === 'unknown' ? 'The purchase may have been made; its outcome is being checked. Do not pay again.' : `Fragment Stars API: ${message}`,
      [{ path: 'code', message: code }]
    );
  };

  // 1. The price now.
  let prices;
  try {
    prices = await client(svc).prices();
    priced(svc, row.stars, prices);
  } catch (error) {
    return fail(error.message, error.code || 'NO_PRICE');
  }
  const quotedPerStar = isUsdt(svc) ? row.payment.usdt_per_star : row.payment.ton_per_star;
  const perStar = isUsdt(svc) ? prices.usdtPerStar : prices.tonPerStar;
  if (perStar > quotedPerStar * (1 + settings.bufferPercent / 100) + 1e-12) {
    return fail(`The price rose from ${quotedPerStar} to ${perStar} per Star: get a new price`, 'PRICE_CHANGED');
  }

  const [treasury, payer] = await Promise.all([wallets(svc).treasury(), wallets(svc).payer()]);
  const treasuryAddress = treasury.wallet.address.toString();
  const payerAddress = payer.wallet.address.toString({ bounceable: false });
  if (treasury.wallet.address.equals(payer.wallet.address)) return fail('The payment wallet is the treasury', 'SAME_WALLET');

  // 2. The service must derive our payment wallet from the seed.
  if (svc.resolvedPayer !== payerAddress) {
    try {
      await client(svc).resolveWallet({ mnemonic: settings.walletMnemonic, address: payerAddress });
      svc.resolvedPayer = payerAddress;
    } catch (error) {
      return fail(`The service does not find the payment wallet ${payerAddress}: ${error.message}`, error.code || 'WALLET_MISMATCH');
    }
  }

  // 3. Top the payment wallet up.
  const need = targets(svc, row, prices);
  const have = await wallets(svc).balances(payerAddress);
  const sendUsdt = need.usdt > 0 ? Math.max(0, ceilTo(need.usdt - (have.usdt ?? 0), 6)) : 0;
  const sendGram = Math.max(0, ceilTo(need.gram - have.gram, 9));
  const funding = { need, had: have, usdt: sendUsdt, gram: sendGram };
  await row.update({ payment: { ...row.payment, funding } });

  if (sendUsdt > 0 || sendGram > 0) {
    const reserve = await wallets(svc).balances(treasuryAddress);
    const gramNeeded = sendGram + (sendUsdt > 0 ? Number(jetton.TRANSFER_GAS) / 1e9 : 0) + TREASURY_GAS;
    if (sendUsdt > 0 && (reserve.usdt ?? 0) < sendUsdt) {
      return fail(`The treasury has ${reserve.usdt ?? 0} USDT, ${sendUsdt} USDT are needed`, 'TREASURY_SHORT');
    }
    if (reserve.gram < gramNeeded) {
      return fail(`The treasury has ${reserve.gram.toFixed(4)} GRAM, ${gramNeeded.toFixed(4)} GRAM are needed`, 'TREASURY_SHORT');
    }

    const transfers = [];
    if (sendUsdt > 0) transfers.push({ asset: 'USDT', to: payerAddress, amount: sendUsdt });
    if (sendGram > 0) transfers.push({ asset: 'GRAM', to: payerAddress, amount: sendGram });
    try {
      await wallets(svc).send('treasury', transfers);
    } catch (error) {
      // Between our own wallets: nothing is lost, it may just land later.
      return fail(`Topping up the payment wallet: ${error.message}`, 'FUNDING_FAILED');
    }
    Audit.log('stars_treasury.payer_funded', null, { id: row.id, usdt: sendUsdt, gram: sendGram });

    if (!(await waitForFunds(svc, payerAddress, need))) {
      return fail('The top-up did not reach the payment wallet in time; nothing was bought (it stays there for the next order)', 'FUNDING_SLOW');
    }
  }

  // 4. The purchase.
  await row.update({ stars_before: await svc.marketStars() });
  let accepted;
  try {
    accepted = await client(svc).buyStars({
      username: row.recipient,
      amount: row.stars,
      mnemonic: settings.walletMnemonic,
      address: payerAddress,
      paymentMethod: settings.paymentMethod,
    });
  } catch (error) {
    // An answered 4xx is a refusal before anything was signed; anything
    // else (no answer, 5xx) may have gone through.
    const refused = error.answered && error.status && error.status < 500;
    return fail(error.message, error.code || 'UNKNOWN', refused ? 'failed' : 'unknown');
  }
  if (!accepted.request_id) return fail('The service gave no request id', 'NO_REQUEST_ID', 'unknown');
  await row.update({ provider_order_id: String(accepted.request_id), payment: { ...row.payment, accepted: { mode: accepted.mode ?? null, commission_rate: accepted.commission_rate ?? null } } });
  Audit.log('stars_treasury.queued', null, { id: row.id, requestId: accepted.request_id, stars: row.stars, adminId });

  const outcome = await follow(svc, row, svc.purchaseWaitMs ?? PURCHASE_WAIT_MS);
  if (outcome === 'failed') return fail(row.error || 'The purchase failed', 'PURCHASE_FAILED');
  if (outcome !== 'success') {
    await row.update({ status: 'unknown', error: 'Still in the service\'s queue' });
    svc.later(() => refreshLater(svc, row.id, 10), 30_000);
    throw AppError.conflict('The purchase is still in the service\'s queue; its outcome is being checked. Do not pay again.', [{ path: 'code', message: 'QUEUED' }]);
  }
  return row;
}

// Follows a queued purchase until it ends or `waitMs` passes: 'success',
// 'failed' or 'pending'.
async function follow(svc, row, waitMs) {
  const deadline = Date.now() + waitMs;
  for (;;) {
    const state = await client(svc).queue(row.provider_order_id).catch(() => null);
    const status = state?.status;
    if (status === 'completed') {
      await row.update({ status: 'success', error: null, tx_hash: state.result?.transaction_hash || state.result?.tx_hash || null });
      Audit.log('stars_treasury.paid', null, { id: row.id, provider: PROVIDER, stars: row.stars, usdt: row.usdt_cost !== null ? Number(row.usdt_cost) : null });
      svc.later(() => svc.recordStarsAfter(row.id), 60_000);
      svc.later(() => sweep(svc).catch(() => undefined), SWEEP_DELAY_MS);
      return 'success';
    }
    if (status === 'failed' || status === 'timeout') {
      // No-KYC: what was paid for a failed purchase comes back to the
      // payment wallet, and from there to the treasury.
      await row.update({ status: 'failed', error: `${status}: ${state.error || 'the service could not buy'}` });
      svc.later(() => sweep(svc).catch(() => undefined), SWEEP_DELAY_MS);
      return 'failed';
    }
    if (Date.now() > deadline) return 'pending';
    await sleep(svc.pollMs ?? 4000);
  }
}

async function refreshLater(svc, id, attemptsLeft) {
  const row = await svc.model().findByPk(id);
  if (!row || row.status !== 'unknown' || !row.provider_order_id) return;
  const outcome = await follow(svc, row, 0);
  if (outcome === 'pending' && attemptsLeft > 1) svc.later(() => refreshLater(svc, id, attemptsLeft - 1), 60_000);
}

async function refresh(svc, row) {
  if (!row.provider_order_id) return row;
  await follow(svc, row, 0);
  return row;
}

// What is left on the payment wallet beyond the GRAM float goes back to
// the treasury. Returns what was sent, or null.
async function sweep(svc) {
  if (await blocker(svc)) return null;
  const [treasury, payer] = await Promise.all([wallets(svc).treasury(), wallets(svc).payer()]);
  const payerAddress = payer.wallet.address.toString({ bounceable: false });
  const have = await wallets(svc).balances(payerAddress);
  const transfers = [];
  if ((have.usdt ?? 0) >= 0.01) transfers.push({ asset: 'USDT', to: treasury.wallet.address.toString(), amount: Math.floor(have.usdt * 1e6) / 1e6 });
  const spareGram = have.gram - api(svc).gramFloat - (transfers.length ? Number(jetton.TRANSFER_GAS) / 1e9 : 0) - 0.02;
  if (spareGram >= 0.1) transfers.push({ asset: 'GRAM', to: treasury.wallet.address.toString(), amount: Math.floor(spareGram * 1e9) / 1e9 });
  if (!transfers.length) return null;
  await wallets(svc).send('payer', transfers);
  Audit.log('stars_treasury.payer_swept', null, { transfers });
  return transfers;
}

// The payment wallet as shown on the admin page.
async function payerStatus(svc) {
  try {
    const payer = await wallets(svc).payer();
    const address = payer.wallet.address.toString({ bounceable: false });
    const balances = await wallets(svc).balances(address).catch(() => ({ gram: null, usdt: null }));
    return { version: payer.version, address, balance_ton: balances.gram, balance_usdt: balances.usdt };
  } catch (_error) {
    return null;
  }
}

module.exports = { PROVIDER, blocker, quote, pay, refresh, sweep, payerStatus, networkWallets, wallets, client };
