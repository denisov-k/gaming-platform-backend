// A player's permanent address for paying USDT in one network
// (services/ChainDeposits). Kept in sync with migration 023_chain-deposits.
//
// provider: 'own' (derived from our key; derivation_index is the player's
// id) or a gateway's name (external_id is its id for the address).
module.exports = (sequelize, Sequelize) => {
  return sequelize.define("deposit_addresses", {
    user_id: { type: Sequelize.INTEGER, allowNull: false },
    network: { type: Sequelize.STRING(16), allowNull: false },
    provider: { type: Sequelize.STRING(32), allowNull: false },
    address: { type: Sequelize.STRING(128), allowNull: false },
    derivation_index: { type: Sequelize.INTEGER, allowNull: true },
    external_id: { type: Sequelize.STRING(128), allowNull: true },
  });
};
