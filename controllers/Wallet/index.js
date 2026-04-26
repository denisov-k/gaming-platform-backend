const axios = require('axios');

const Transactions = require('../../controllers/Transactions');
const Audit = require('../../services/Audit');
const Config = require('../../services/Config').data.ton;

const POLL_INTERVAL_MS = 5000;
const MAX_TRANSACTIONS = 100;

let lastProcessedLt = null;
let isPolling = false;

async function getTransactions(account) {
  const transport = axios.create({
    baseURL: Config.apiBaseUrl,
    timeout: 30000,
  });

  const response = await transport.get('/transactions', {
    params: {
      account,
      limit: MAX_TRANSACTIONS,
      offset: 0,
      sort: 'desc'
    }
  });

  return response.data?.transactions || [];
}

module.exports = async function startWalletListener() {
  if (isPolling) {
    return;
  }

  isPolling = true;
  const treasuryAddress = await Transactions.getTreasuryAddress();
  Audit.log('wallet.listener.started', null, { address: treasuryAddress });

  const checkTransactions = async () => {
    try {
      const history = await getTransactions(treasuryAddress);
      const pendingTransactions = await Transactions.getPendingWalletDepositRequests();
      const pendingByMemo = new Map(
        pendingTransactions.map((transaction) => [transaction.reason_data?.memo, transaction])
      );

      const orderedHistory = [...history].reverse();

      for (const blockchainTransaction of orderedHistory) {
        const lt = Number(blockchainTransaction.lt);

        if (Number.isFinite(lastProcessedLt) && lt <= lastProcessedLt) {
          continue;
        }

        const value = Number(blockchainTransaction.in_msg?.value || 0) / 1_000_000_000;
        const memo = extractComment(blockchainTransaction);

        if (!memo || value <= 0) {
          lastProcessedLt = lt;
          continue;
        }

        const pendingTransaction = pendingByMemo.get(memo);

        if (!pendingTransaction) {
          lastProcessedLt = lt;
          continue;
        }

        if (Number(pendingTransaction.reason_data?.payment_amount || pendingTransaction.amount) !== Number(value)) {
          Audit.log('wallet.listener.amount_mismatch', null, {
            transactionId: pendingTransaction.id,
            memo,
            expectedAmount: pendingTransaction.reason_data?.payment_amount || pendingTransaction.amount,
            actualAmount: value,
          });
          lastProcessedLt = lt;
          continue;
        }

        await Transactions.applyPendingDepositById(pendingTransaction.id, {
          source: 'wallet',
          status: 'completed',
          paid_at: new Date().toISOString(),
          tx_hash: blockchainTransaction.hash,
          lt,
          source_address: blockchainTransaction.in_msg?.source || null,
        });

        lastProcessedLt = lt;

        Audit.log('wallet.listener.deposit_applied', null, {
          transactionId: pendingTransaction.id,
          userId: pendingTransaction.user_id,
          memo,
          hash: blockchainTransaction.hash,
        });
      }
    } catch (error) {
      Audit.log('wallet.listener.fetch_failed', null, { error: error.message || String(error) });
    } finally {
      setTimeout(checkTransactions, POLL_INTERVAL_MS);
    }
  };

  return checkTransactions();
};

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
