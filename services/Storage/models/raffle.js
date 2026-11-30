// A weekly prize draw for inviting friends (services/Raffle). Kept in sync
// with migration 017_weekly-raffle.
module.exports = (sequelize, Sequelize) => {
  return sequelize.define("raffles", {
    // When the draw takes place; one draw per moment.
    draw_at: {
      type: Sequelize.DATE,
      allowNull: false,
      unique: true
    },
    // Friends invited from this moment on bring tickets (the previous draw;
    // a draw without enough tickets passes its start on to the next one).
    tickets_from: {
      type: Sequelize.DATE,
      allowNull: true
    },
    // open: tickets are being collected; drawn: a winner was picked;
    // rolled_over: too few tickets, everything moved to the next week.
    status: {
      type: Sequelize.STRING(16),
      allowNull: false,
      defaultValue: 'open'
    },
    // The prize: a market collection ("market-<collection id>").
    prize_gift_id: {
      type: Sequelize.STRING(64),
      allowNull: false
    },
    prize_name: {
      type: Sequelize.STRING,
      allowNull: true
    },
    min_tickets: {
      type: Sequelize.INTEGER,
      allowNull: false
    },
    friend_min_wager: {
      type: Sequelize.DECIMAL(18, 2),
      allowNull: false
    },
    total_tickets: {
      type: Sequelize.INTEGER,
      allowNull: true
    },
    winner_user_id: {
      type: Sequelize.INTEGER,
      allowNull: true
    },
    winner_tickets: {
      type: Sequelize.INTEGER,
      allowNull: true
    },
    // The withdrawal request through which the prize goes out (a moderator
    // approves it like any gift withdrawal).
    prize_request_id: {
      type: Sequelize.INTEGER,
      allowNull: true
    },
    drawn_at: {
      type: Sequelize.DATE,
      allowNull: true
    },
    // Bot messages (migration 018): tickets each player was told about, by
    // user id; the reminder before the draw; the results.
    notified_tickets: {
      type: Sequelize.JSONB,
      allowNull: false,
      defaultValue: {}
    },
    reminded_at: {
      type: Sequelize.DATE,
      allowNull: true
    },
    results_sent_at: {
      type: Sequelize.DATE,
      allowNull: true
    }
  });
};
