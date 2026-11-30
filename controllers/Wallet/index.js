const axios = require('axios');

const Transactions = require('../../controllers/Transactions');
const Storage = require('../../services/Storage');
const Audit = require('../../services/Audit');
const Config = require('../../services/Config').data.ton;

const AppState = Storage.db.appState;

const POLL_INTERVAL_MS = 5000;
const PAGE_SIZE = 100;
// Upper bound on pages read per tick, so a long backlog is caught up over
// several ticks instead of one unbounded loop.
const MAX_PAGES_PER_TICK = 50;
const EXPIRY_SWEEP_INTERVAL_MS = 60_000;
// Unpaid requests are only marked expired this long after their deadline. A
// payment made before the deadline is still credited after that (see
// processTransaction), so this only affects what the user sees in history.
const EXPIRY_GRACE_MS = 10 * 60_000;
const WALLET_DEPOSIT_REASON = 'deposit_wallet';
const MEMO_PREFIX = 'topup:';
const NANO = 1_000_000_000;

let isPolling = false;
let transport = null;
let lastExpirySweepAt = 0;
// Set when the API turns out not to honour start_lt; the listener then falls
// back to reading only the latest page, as it did before the cursor existed.
let cursorPagingUnsupported = false;

function getTransport() {
  if (!transport) {
    transport = axios.create({
      baseURL: Config.apiBaseUrl,
      timeout: 30000,
    });
  }

  return transport;
}

async function fetchTransactions(account, params) {
  const response = await getTransport().get('/transactions', {
    params: {
      account,
      limit: PAGE_SIZE,
      offset: 0,
      ...params,
    }
  });

  return response.data?.transactions || [];
}

function getCursorKey(treasuryAddress) {
  return `wallet_listener.last_lt:${treasuryAddress}`;
}

async function loadCursor(treasuryAddress) {
  const row = await AppState.findOne({
    where: {
      key: getCursorKey(treasuryAddress)
    }
  });

  return parseLt(row?.value?.lt);
}

async function saveCursor(treasuryAddress, lt) {
  await AppState.upsert({
    key: getCursorKey(treasuryAddress),
    value: {
      lt: lt.toString(),
      saved_at: new Date().toISOString(),
    }
  });
}

function parseLt(value) {
  if (value === null || typeof value === 'undefined' || value === '') {
    return null;
  }

  try {
    return BigInt(value);
  } catch (_error) {
    return null;
  }
}

function parseNano(value) {
  try {
    return BigInt(value || 0);
  } catch (_error) {
    return 0n;
  }
}

function extractComment(transaction) {
  const decodedComment =
    transaction.in_msg?.decoded_body?.comment ||
    transaction.in_msg?.message_content?.decoded?.comment ||
    transaction.in_msg?.message_content?.body ||
    transaction.in_msg?.msg_data?.text ||
    null;

  if (!decodedComment) {
    return null;
  }

  return String(decodedComment).trim();
}

// Handles one incoming blockchain transaction. Throws only on transient
// failures (database), so the caller keeps the cursor and retries it.
async function processTransaction(blockchainTransaction) {
  const valueNano = parseNano(blockchainTransaction.in_msg?.value);
  const memo = extractComment(blockchainTransaction);

  if (!memo || !memo.startsWith(MEMO_PREFIX) || valueNano <= 0n) {
    return;
  }

  const depositRequest = await Transactions.findWalletDepositByMemo(memo);

  if (!depositRequest || depositRequest.executed_at) {
    return;
  }

  const expectedAmount = Number(depositRequest.reason_data?.payment_amount || depositRequest.amount);
  const expectedNano = BigInt(Math.round(expectedAmount * NANO));

  // Compared in whole nanotons. Paying more than requested is accepted.
  if (valueNano < expectedNano) {
    Audit.log('wallet.listener.amount_mismatch', null, {
      transactionId: depositRequest.id,
      memo,
      expectedAmount,
      actualAmount: Number(valueNano) / NANO,
      hash: blockchainTransaction.hash,
    });
    return;
  }

  // Expiry is judged by when the payment was made on-chain, not by when the
  // listener got to it, so listener downtime never costs a user a payment.
  // A payment made after the deadline is not credited automatically: the
  // quoted rate is no longer valid, so it goes to manual review.
  const paidAtSeconds = Number(blockchainTransaction.now);
  const paidAtMs = Number.isFinite(paidAtSeconds) && paidAtSeconds > 0 ? paidAtSeconds * 1000 : Date.now();

  if (paidAtMs > Transactions.getDepositExpiresAt(depositRequest)) {
    await Transactions.expirePendingDepositById(depositRequest.id, {
      expired_reason: 'paid_after_deadline',
      late_tx_hash: blockchainTransaction.hash,
      late_paid_at: new Date(paidAtMs).toISOString(),
    });

    Audit.log('wallet.listener.deposit_expired', null, {
      transactionId: depositRequest.id,
      userId: depositRequest.user_id,
      memo,
      hash: blockchainTransaction.hash,
      paidAt: new Date(paidAtMs).toISOString(),
    });
    return;
  }

  await Transactions.applyPendingDepositById(depositRequest.id, {
    source: 'wallet',
    status: 'completed',
    paid_at: new Date(paidAtMs).toISOString(),
    paid_amount: Number(valueNano) / NANO,
    tx_hash: blockchainTransaction.hash,
    lt: String(blockchainTransaction.lt),
    source_address: blockchainTransaction.in_msg?.source || null,
  });

  Audit.log('wallet.listener.deposit_applied', null, {
    transactionId: depositRequest.id,
    userId: depositRequest.user_id,
    memo,
    hash: blockchainTransaction.hash,
  });
}

// Processes transactions newer than the cursor in ascending lt order and
// returns the lt of the last one handled. If one fails, everything before it
// is still saved and the failing one is retried on the next tick.
async function processBatch(treasuryAddress, transactions, cursor) {
  const ordered = transactions
    .map((item) => ({ item, lt: parseLt(item.lt) }))
    .filter((entry) => entry.lt !== null && (cursor === null || entry.lt > cursor))
    .sort((a, b) => (a.lt < b.lt ? -1 : a.lt > b.lt ? 1 : 0));

  let processedLt = cursor;

  try {
    for (const entry of ordered) {
      await processTransaction(entry.item);
      processedLt = entry.lt;
    }
  } finally {
    if (processedLt !== null && processedLt !== cursor) {
      await saveCursor(treasuryAddress, processedLt);
    }
  }

  return processedLt;
}

// First run, or an API without start_lt support: read the latest page only.
async function processLatestPage(treasuryAddress, cursor) {
  const latest = await fetchTransactions(treasuryAddress, { sort: 'desc' });
  return processBatch(treasuryAddress, latest, cursor);
}

// Walks forward from the stored cursor page by page until it reaches the
// head of the chain, so nothing is skipped after downtime or a burst.
async function catchUp(treasuryAddress, startCursor) {
  let cursor = startCursor;

  for (let page = 0; page < MAX_PAGES_PER_TICK; page += 1) {
    const transactions = await fetchTransactions(treasuryAddress, {
      sort: 'asc',
      start_lt: cursor.toString(),
    });

    const olderThanCursor = transactions.filter((item) => {
      const lt = parseLt(item.lt);
      return lt !== null && lt < cursor;
    }).length;

    if (olderThanCursor > 0) {
      // start_lt was ignored: paging forward would silently stall, so fall
      // back to the latest-page mode and make the problem visible.
      cursorPagingUnsupported = true;
      Audit.log('wallet.listener.cursor_paging_unsupported', null, {
        address: treasuryAddress,
        cursor: cursor.toString(),
      });
      return processLatestPage(treasuryAddress, cursor);
    }

    const nextCursor = await processBatch(treasuryAddress, transactions, cursor);
    const advanced = nextCursor !== null && nextCursor > cursor;
    cursor = nextCursor;

    if (!advanced || transactions.length < PAGE_SIZE) {
      break;
    }
  }

  return cursor;
}

async function sweepExpiredRequests() {
  if (Date.now() - lastExpirySweepAt < EXPIRY_SWEEP_INTERVAL_MS) {
    return;
  }

  lastExpirySweepAt = Date.now();

  const ttlMs = Transactions.getDepositTtlMs(WALLET_DEPOSIT_REASON);
  const expiredCount = await Transactions.expireStalePendingDeposits(
    WALLET_DEPOSIT_REASON,
    new Date(Date.now() - ttlMs - EXPIRY_GRACE_MS)
  );

  if (expiredCount > 0) {
    Audit.log('wallet.listener.requests_expired', null, { count: expiredCount });
  }
}

async function tick(treasuryAddress) {
  const cursor = await loadCursor(treasuryAddress);

  if (cursor === null || cursorPagingUnsupported) {
    await processLatestPage(treasuryAddress, cursor);
  } else {
    await catchUp(treasuryAddress, cursor);
  }

  await sweepExpiredRequests();
}

module.exports = async function startWalletListener() {
  if (isPolling) {
    return;
  }

  isPolling = true;
  // The current treasury, and earlier wallet versions still watched after a
  // switch (services/TonTreasury): a deposit sent to the old address is not
  // lost. Each address keeps its own cursor.
  const watched = await require('../../services/TonTreasury').watchedAddresses();
  Audit.log('wallet.listener.started', null, { addresses: watched });

  const checkTransactions = async () => {
    try {
      for (const { address } of watched) {
        await tick(address);
      }
    } catch (error) {
      Audit.log('wallet.listener.fetch_failed', null, { error: error.message || String(error) });
    } finally {
      setTimeout(checkTransactions, POLL_INTERVAL_MS);
    }
  };

  return checkTransactions();
};

// Exposed for tests.
// The latest outgoing transfer from `account` whose comment is exactly
// `comment` (payouts carry "Withdrawal #<id>"), or null. Looks through the
// last `pages` pages of the account's transactions.
async function findOutgoingByComment(account, comment, pages = 3) {
  let endLt;

  for (let page = 0; page < pages; page += 1) {
    const transactions = await fetchTransactions(account, {
      sort: 'desc',
      ...(endLt ? { end_lt: endLt } : {}),
    });

    for (const transaction of transactions) {
      for (const message of transaction.out_msgs || []) {
        const text = message.message_content?.decoded?.comment ?? null;

        if (text === comment) {
          return {
            hash: transaction.hash,
            lt: transaction.lt,
            at: transaction.now ? new Date(transaction.now * 1000).toISOString() : null,
            destination: message.destination || null,
            value_nano: message.value || null,
          };
        }
      }
    }

    if (transactions.length < PAGE_SIZE) {
      return null;
    }

    // The next page ends just before the oldest transaction seen.
    endLt = (BigInt(transactions[transactions.length - 1].lt) - 1n).toString();
  }

  return null;
}

module.exports.findOutgoingByComment = findOutgoingByComment;
module.exports.processTransaction = processTransaction;
module.exports.processBatch = processBatch;
module.exports.tick = tick;
