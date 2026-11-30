// Fragment API v3 (fragment-api.net, Lenvio Software), written against its
// protocol rather than through its SDK: the treasury's keys stay in our code.
//
//   sign-in   GET /v3/auth/challenge -> nonce; POST /v3/auth with a TON
//             Connect ton_proof signed by the wallet key -> auth_key
//   order     POST /v3/orders -> the order and the payment messages to send
//   pay       we check every message, sign one external message from the
//             treasury and POST /v3/orders/submit; they broadcast it
//   status    GET /v3/orders/{id}
//
// Nothing is signed that does not match what was asked for: the recipient
// addresses come from their /v3/config, the amount is capped per order and
// per Star, and their fee is capped.
const crypto = require('crypto');
const axios = require('axios');
const { sign } = require('@ton/crypto');
const { Address, Cell, beginCell, external, internal, storeMessage } = require('@ton/core');
// The W5 message layout, as @ton/ton writes it (see signV5R1 below).
const { storeOutListExtendedV5R1, patchV5R1ActionsSendMode } = require('@ton/ton/dist/wallets/v5r1/WalletV5R1Actions');
const { storeWalletIdV5R1 } = require('@ton/ton/dist/wallets/v5r1/WalletV5R1WalletId');
const { WalletContractV5R1 } = require('@ton/ton');

const PROOF_DOMAIN = 'api.fragment-api.net';
const NANO = 1_000_000_000n;
// Mainnet's global id, as their payment requests name it.
const MAINNET = '-239';

const sha256 = (data) => crypto.createHash('sha256').update(data).digest();
const toTon = (nano) => Number(BigInt(nano)) / 1e9;

// The wallet versions the service accepts, in its spelling.
const WALLET_TYPES = { v4: 'v4r2', v5r1: 'v5r1' };
function walletTypeOf(version) {
  return WALLET_TYPES[version] || null;
}

// The bounce flag a friendly address asks for; raw addresses bounce.
function bounceableOf(value) {
  return Address.isFriendly(value) ? Address.parseFriendly(value).isBounceable : true;
}

// An error from the service, with its code (ORDER_NOT_POSSIBLE, ...).
class FragmentApiError extends Error {
  constructor(code, message, details = {}) {
    super(message || code);
    this.code = code;
    Object.assign(this, details);
  }
}

// The TON Connect ton_proof v2 signature: what the service checks to know the
// request comes from the owner of `address`.
function buildProof({ address, secretKey, payload, timestamp, domain = PROOF_DOMAIN }) {
  const workchain = Buffer.alloc(4);
  workchain.writeInt32BE(address.workChain);
  const domainBytes = Buffer.from(domain, 'utf8');
  const domainLength = Buffer.alloc(4);
  domainLength.writeUInt32LE(domainBytes.length);
  const time = Buffer.alloc(8);
  time.writeBigUInt64LE(BigInt(timestamp));

  const message = Buffer.concat([
    Buffer.from('ton-proof-item-v2/', 'utf8'),
    workchain,
    address.hash,
    domainLength,
    domainBytes,
    time,
    Buffer.from(payload, 'utf8'),
  ]);
  const signed = sha256(Buffer.concat([Buffer.from([0xff, 0xff]), Buffer.from('ton-connect', 'utf8'), sha256(message)]));

  return { timestamp, domain, payload, signature: sign(signed, secretKey).toString('base64') };
}

// Checks the payment messages of a no-KYC order against what we expect.
// Returns { totalNano, perStarTon }; throws UNTRUSTED_PAYMENT otherwise.
function verifyPayment({ order, payment, config, request, limits, now = Date.now() }) {
  const fail = (reason) => {
    throw new FragmentApiError('UNTRUSTED_PAYMENT', `The payment request was refused: ${reason}`);
  };

  if (!order || !payment || !Array.isArray(payment.messages) || !payment.messages.length) fail('no payment messages');
  if (order.product !== 'stars') fail('not a Stars order');
  if (Number(order.amount) !== Number(request.amount)) fail('another amount of Stars');
  if (String(order.username || '').replace(/^@/, '').toLowerCase() !== String(request.username).replace(/^@/, '').toLowerCase()) {
    fail('another recipient');
  }
  if (String(payment.network) !== MAINNET) fail('not mainnet');
  const validUntil = Number(payment.valid_until || order.valid_until);
  if (!(validUntil * 1000 > now)) fail('the request has expired');

  // No-KYC: everything goes to the service's middle wallet, which pays
  // Fragment itself.
  const allowed = [config.middle_wallet].filter(Boolean).map((value) => Address.parse(value));
  if (!allowed.length) fail('the service did not name its wallet');

  let totalNano = 0n;
  for (const message of payment.messages) {
    if (message.role !== 'middle') fail(`unexpected message role "${message.role}"`);
    let to;
    try {
      to = Address.parse(message.address);
    } catch (_error) {
      fail('an unreadable address');
    }
    if (!allowed.some((address) => address.equals(to))) fail('an unknown address');
    const nano = BigInt(message.amount);
    if (nano <= 0n) fail('an empty transfer');
    totalNano += nano;
  }

  const total = toTon(totalNano);
  if (total > limits.maxTonPerOrder) fail(`${total} TON is above the limit of ${limits.maxTonPerOrder} TON per order`);

  // Their fee over the price they quote.
  const cost = Number(order.cost);
  if (!(cost > 0)) fail('no price');
  // `cost` may already include their fee; then this is about 0%.
  const feePercent = ((total - cost) / cost) * 100;
  if (feePercent > limits.maxFeePercent + 0.01) fail(`a fee of ${feePercent.toFixed(2)}% is above ${limits.maxFeePercent}%`);

  // The price per Star in dollars, at the current TON price.
  const perStarTon = total / Number(order.amount);
  if (limits.maxUsdPerStar) {
    if (!(limits.tonUsd > 0)) fail('no TON price to check the price per Star');
    const perStarUsd = perStarTon * limits.tonUsd;
    if (perStarUsd > limits.maxUsdPerStar) {
      fail(`${perStarUsd.toFixed(4)} $ per Star is above ${limits.maxUsdPerStar} $`);
    }
  }

  return { totalNano, total, perStarTon, feePercent, validUntil };
}

// A signed W5 (v5r1) external request. Same layout as @ton/ton's
// createWalletTransferV5R1, except that the deadline is always written: for
// seqno 0 (a wallet not deployed yet) the library writes 0xFFFFFFFF, "valid
// forever", which Fragment API refuses as outliving the payment request. The
// W5 contract checks the deadline the same way at any seqno.
function signV5R1({ wallet, secretKey, seqno, validUntil, sendMode, messages }) {
  const actions = patchV5R1ActionsSendMode(wallet.createActions({ messages, sendMode }), 'external');
  const signing = beginCell()
    .storeUint(WalletContractV5R1.OpCodes.auth_signed_external, 32)
    .store(storeWalletIdV5R1(wallet.walletId))
    .storeUint(validUntil, 32)
    .storeUint(seqno, 32)
    .store(storeOutListExtendedV5R1(actions));
  const signature = sign(signing.endCell().hash(), secretKey);
  return beginCell().storeBuilder(signing).storeBuffer(signature).endCell();
}

class FragmentClient {
  // treasury: services/TonTreasury; store: { get(), set(value) } for the
  // auth key; http: an axios-like instance (tests pass their own).
  constructor({ baseUrl, treasury, store, http }) {
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.treasury = treasury;
    this.store = store;
    this.http = http || axios.create({ timeout: 60_000 });
    this.authKey = null;
    this.configCache = null;
  }

  async request(method, path, { data, auth = true } = {}) {
    const headers = {};
    if (auth) headers.Authorization = `Bearer ${await this.signIn()}`;

    try {
      const response = await this.http.request({ method, url: `${this.baseUrl}${path}`, data, headers });
      return response.data;
    } catch (error) {
      const body = error.response?.data || {};
      if (error.response?.status === 401 && auth) {
        // The key expired or was revoked: sign in again once.
        this.authKey = null;
        await this.store.set(null);
      }
      throw new FragmentApiError(body.error_code || (error.response ? `HTTP_${error.response.status}` : 'NETWORK'), [body.message || error.message, body.reason].filter(Boolean).join(': '), {
        status: error.response?.status ?? null,
        resign: Boolean(body.resign),
        // What exactly the service did not accept (e.g. for INVALID_SIGNED_MESSAGE).
        reason: body.reason || null,
      });
    }
  }

  // The auth key: kept across restarts; made with a wallet signature when
  // there is none.
  async signIn() {
    if (this.authKey) return this.authKey;
    const saved = await this.store.get();
    const { wallet, key, version } = await this.treasury.open();
    const address = wallet.address.toString();
    if (saved?.key && saved.address === address) {
      this.authKey = saved.key;
      return this.authKey;
    }

    const challenge = await this.request('get', '/v3/auth/challenge', { auth: false });
    // "fragment-api/v3:<nonce>:<sha256 hex of the Fragment cookies>"; without
    // cookies (no-KYC) the last part is empty, as in their SDK.
    const payload = `fragment-api/v3:${challenge.nonce}:`;
    const proof = buildProof({ address: wallet.address, secretKey: key.secretKey, payload, timestamp: Math.floor(Date.now() / 1000) });

    const result = await this.request('post', '/v3/auth', {
      auth: false,
      data: { public_key: key.publicKey.toString('hex'), wallet_type: walletTypeOf(version), fragment_cookies: null, proof },
    });
    if (!result?.auth_key) throw new FragmentApiError('AUTH_FAILED', 'The service gave no key');

    // The service works out the wallet from the key; it must be ours, or the
    // orders it prepares would be for another wallet.
    let theirs = null;
    try {
      theirs = result.wallet?.address ? Address.parse(result.wallet.address) : null;
    } catch (_error) {
      theirs = null;
    }
    if (!theirs || !theirs.equals(wallet.address)) {
      throw new FragmentApiError('WALLET_MISMATCH', `The service signed in another wallet (${result.wallet?.address || 'none'})`);
    }

    this.authKey = result.auth_key;
    await this.store.set({ key: result.auth_key, address, at: new Date().toISOString() });
    return this.authKey;
  }

  // The service's wallets and fees; cached for 10 minutes.
  async config() {
    if (this.configCache && Date.now() - this.configCache.at < 600_000) return this.configCache.value;
    const value = await this.request('get', '/v3/config', { auth: false });
    this.configCache = { at: Date.now(), value };
    return value;
  }

  // A Stars order, no-KYC, not paid yet: { order, payment }.
  async createStarsOrder({ username, amount, idempotencyKey }) {
    const result = await this.request('post', '/v3/orders', {
      data: {
        product: 'stars',
        username,
        amount,
        kyc: false,
        show_sender: false,
        idempotency_key: idempotencyKey,
      },
    });
    return { order: result.order, payment: result.payment };
  }

  async getOrder(id) {
    const result = await this.request('get', `/v3/orders/${encodeURIComponent(id)}`);
    return { order: result.order || result, payment: result.payment || null };
  }

  // Signs the checked messages as one external message from the treasury.
  // `seqno` comes from the chain (the caller reads it).
  async signPayment({ payment, seqno, validUntil }) {
    const { wallet, key, version } = await this.treasury.open();
    const messages = payment.messages.map((message) => internal({
      to: Address.parse(message.address),
      value: BigInt(message.amount),
      // As their SDK does: the flag of the address form (UQ... is
      // non-bounceable, EQ... and raw 0:... are bounceable). Their server
      // compares the signed messages with the request.
      bounce: bounceableOf(message.address),
      body: message.payload ? Cell.fromBase64(message.payload) : undefined,
    }));

    // The wallet refuses the message after this moment; it must not outlive
    // the payment request (their server checks), so a few seconds are kept.
    const deadline = Math.min(Number(validUntil) - 5, Math.floor(Date.now() / 1000) + 120);
    if (!(deadline > Math.floor(Date.now() / 1000) + 10)) {
      throw new FragmentApiError('PAYMENT_EXPIRED', 'The payment request expires too soon; get a new price');
    }

    // The library writes "valid forever" for a v4 wallet's first message,
    // which the service refuses; a TON Space wallet is deployed already.
    if (version !== 'v5r1' && seqno === 0) {
      throw new FragmentApiError('WALLET_NOT_DEPLOYED', 'The treasury wallet has never sent anything; send any small transfer from it first');
    }

    const transfer = version === 'v5r1'
      ? signV5R1({ wallet, secretKey: key.secretKey, seqno, validUntil: deadline, sendMode: this.treasury.sendMode(), messages })
      : wallet.createTransfer({ seqno, secretKey: key.secretKey, sendMode: this.treasury.sendMode(), messages, timeout: deadline });

    // A brand-new wallet is deployed by its first message.
    const message = external({ to: wallet.address, init: seqno === 0 ? wallet.init : undefined, body: transfer });
    return beginCell().store(storeMessage(message)).endCell().toBoc().toString('base64');
  }

  async submit(orderId, boc) {
    return this.request('post', '/v3/orders/submit', { data: { orders: [orderId], boc } });
  }
}

module.exports = { FragmentClient, FragmentApiError, buildProof, verifyPayment, bounceableOf, signV5R1, walletTypeOf, NANO };
