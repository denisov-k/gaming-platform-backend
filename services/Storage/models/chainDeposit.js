// A payment seen on a player's deposit address (services/ChainDeposits).
// Kept in sync with migration 023_chain-deposits.
//
// status: pending (confirmed, waiting until the address has received the
// minimum) -> credited (transaction_id: the balance entry).
module.exports = (sequelize, Sequelize) => {
  return sequelize.define("chain_deposits", {
    network: { type: Sequelize.STRING(16), allowNull: false },
    provider: { type: Sequelize.STRING(32), allowNull: false },
    tx_hash: { type: Sequelize.STRING(128), allowNull: false },
    log_index: { type: Sequelize.INTEGER, allowNull: false, defaultValue: 0 },
    address: { type: Sequelize.STRING(128), allowNull: false },
    user_id: { type: Sequelize.INTEGER, allowNull: false },
    token: { type: Sequelize.STRING(16), allowNull: false },
    amount: { type: Sequelize.DECIMAL(30, 6), allowNull: false },
    block_number: { type: Sequelize.BIGINT, allowNull: true },
    status: { type: Sequelize.STRING(16), allowNull: false, defaultValue: 'pending' },
    transaction_id: { type: Sequelize.INTEGER, allowNull: true },
  });
};
