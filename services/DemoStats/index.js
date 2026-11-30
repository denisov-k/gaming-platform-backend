// Report on the crash game's demo mode: who played demo, and how many of
// them went on to play for real and to deposit.
//
// Demo play is stored by the game server; deposits are here. The game server
// gives one row per demo player (by platform user id) from its internal
// endpoint, and the deposits are joined in on this side.
const axios = require('axios');
const Config = require('../Config');
const Storage = require('../Storage');
const AppError = require('../HttpError');

// Every way money comes in: Stars, TON wallet, Crypto Bot.
const DEPOSIT_REASONS = ['deposit', 'deposit_wallet', 'deposit_cryptobot', 'deposit_gift', 'deposit_chain'];
const HOUR_MS = 3600e3;

function median(values) {
  if (!values.length) {
    return null;
  }

  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

const share = (part, total) => (total ? Math.round((part / total) * 1000) / 10 : 0);
const toBalanceUnits = (gameUnits) => Math.round(Number(gameUnits || 0)) / 1000;

async function fetchDemoPlayers(since) {
  const { crashInternalUrl } = Config.data.games;

  if (!crashInternalUrl) {
    throw AppError.serviceUnavailable('CRASH_INTERNAL_URL is not set');
  }

  try {
    const response = await axios.get(`${crashInternalUrl.replace(/\/$/, '')}/internal/demo-stats`, {
      params: { since: since.toISOString() },
      headers: { 'X-Game-Api-Key': Config.data.api.gameKey },
      timeout: 15000,
    });

    return response.data.players || [];
  } catch (error) {
    // Only the status: the request carries the shared key in its headers.
    console.error('Demo stats request failed:', error.response?.status || error.code || error.message);
    throw AppError.serviceUnavailable('Game server did not return demo stats');
  }
}

// First executed deposit of each user, overall and after a given moment.
async function loadDeposits(firstDemoByUser) {
  const userIds = [...firstDemoByUser.keys()];

  if (!userIds.length) {
    return new Map();
  }

  const [rows] = await Storage.db.sequelize.query(
    `SELECT "user_id",
            MIN("executed_at") AS "first_deposit_at",
            COUNT(*)::int AS "deposits",
            SUM("amount") AS "deposited"
       FROM "transactions"
      WHERE "user_id" IN (:userIds)
        AND "type" = 'increase'
        AND "reason" IN (:reasons)
        AND "executed_at" IS NOT NULL
      GROUP BY "user_id";`,
    { replacements: { userIds, reasons: DEPOSIT_REASONS } }
  );

  const [afterRows] = await Storage.db.sequelize.query(
    `SELECT t."user_id",
            MIN(t."executed_at") AS "first_deposit_after_demo_at",
            SUM(t."amount") AS "deposited_after_demo"
       FROM "transactions" t
       JOIN (SELECT * FROM UNNEST(ARRAY[:userIds]::int[], ARRAY[:firstDemo]::timestamptz[])
               AS d("user_id", "first_demo_at")) d ON d."user_id" = t."user_id"
      WHERE t."type" = 'increase'
        AND t."reason" IN (:reasons)
        AND t."executed_at" > d."first_demo_at"
      GROUP BY t."user_id";`,
    {
      replacements: {
        userIds,
        firstDemo: userIds.map((id) => firstDemoByUser.get(id)),
        reasons: DEPOSIT_REASONS,
      },
    }
  );

  const deposits = new Map(rows.map((row) => [Number(row.user_id), row]));
  for (const row of afterRows) {
    const userId = Number(row.user_id);
    deposits.set(userId, { ...deposits.get(userId), ...row });
  }

  return deposits;
}

module.exports = {
  // days: how far back to look at demo activity.
  async getReport({ days = 30, details = false } = {}) {
    const since = new Date(Date.now() - days * 24 * HOUR_MS);
    const players = await fetchDemoPlayers(since);

    const firstDemoByUser = new Map(
      players
        .filter((player) => player.external_id)
        .map((player) => [Number(player.external_id), new Date(player.first_demo_at).toISOString()])
    );
    const deposits = await loadDeposits(firstDemoByUser);

    const rows = players.map((player) => {
      const userId = Number(player.external_id);
      const deposit = deposits.get(userId) || {};
      const firstDemoAt = new Date(player.first_demo_at);
      const depositedBefore = deposit.first_deposit_at
        ? new Date(deposit.first_deposit_at) < firstDemoAt
        : false;
      const firstDepositAfter = deposit.first_deposit_after_demo_at
        ? new Date(deposit.first_deposit_after_demo_at)
        : null;

      return {
        user_id: userId,
        first_demo_at: player.first_demo_at,
        last_demo_at: player.last_demo_at,
        demo_rounds: player.demo_rounds,
        demo_wagered: toBalanceUnits(player.demo_wagered),
        demo_returned: toBalanceUnits(player.demo_returned),
        demo_resets: player.demo_resets,
        real_rounds_after_demo: player.real_rounds_after_demo,
        first_real_after_demo_at: player.first_real_after_demo_at,
        deposited_before_demo: depositedBefore,
        first_deposit_after_demo_at: firstDepositAfter ? firstDepositAfter.toISOString() : null,
        deposited_after_demo: Number(deposit.deposited_after_demo || 0),
        hours_to_deposit: firstDepositAfter
          ? Math.round(((firstDepositAfter - firstDemoAt) / HOUR_MS) * 10) / 10
          : null,
      };
    });

    // Conversion is counted among players who came to demo without a deposit.
    const newcomers = rows.filter((row) => !row.deposited_before_demo);
    const newcomersDeposited = newcomers.filter((row) => row.first_deposit_after_demo_at);
    const playedReal = rows.filter((row) => row.real_rounds_after_demo > 0);

    const summary = {
      since: since.toISOString(),
      demo_players: rows.length,
      demo_rounds: rows.reduce((sum, row) => sum + row.demo_rounds, 0),
      median_demo_rounds: median(rows.map((row) => row.demo_rounds)),
      players_with_resets: rows.filter((row) => row.demo_resets > 0).length,
      played_real_after_demo: playedReal.length,
      played_real_after_demo_percent: share(playedReal.length, rows.length),
      newcomers: newcomers.length,
      newcomers_deposited: newcomersDeposited.length,
      newcomers_deposit_percent: share(newcomersDeposited.length, newcomers.length),
      newcomers_deposited_amount: Math.round(
        newcomersDeposited.reduce((sum, row) => sum + row.deposited_after_demo, 0) * 100
      ) / 100,
      median_hours_to_deposit: median(newcomersDeposited.map((row) => row.hours_to_deposit)),
    };

    return details ? { summary, players: rows } : { summary };
  },
};
