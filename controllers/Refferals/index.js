const { Op } = require("sequelize");
const Storage = require("../../services/Storage");
const User = Storage.db.user;
const ReffererLink = Storage.db.referrerLink;
const Transaction = Storage.db.transaction;
const Money = require("../../services/Money");
const AppError = require("../../services/HttpError");

// Roles: see services/Storage/initial.js.
const ADMIN_ROLE_ID = 3;
const SUPERAGENT_ROLE_ID = 5;
const MAX_PERCENT = 100;

class RefferalsController {

  async getLinksList(userId, type = 'player') {
    const list = await ReffererLink.findAll({
      where: {
        user_id: userId,
        type
      }
    })

    return list.map(item => {
      return {
        id: item.id,
        rakeback: item.rakeback,
        commission: item.commission,
        type: item.type,
        reusable: item.reusable,
        activations: item.activations,
        created_at: item.createdAt
      }
    });
  }

  async getReferralsList(userId) {
    const list = await User.findAll({
      where: {
        referrer_id: userId
      },
      order: [['id', 'DESC']]
    })

    const mappedList = [];

    for (const referral of list) {
      const userTransactions = await Transaction.findAll({
        where: {
          user_id: userId,
          reason: {
            [Op.in]: ['rakeback', 'agency']
          },
          reason_data: {
            source: referral.id,
          }
        }
      })

      const earnings = Money.sumAmounts(userTransactions.map(item => item.amount));

      mappedList.push({
        id: referral.id,
        name: referral.name,
        role: referral.role_id,
        rakeback: referral.rakeback,
        agency: referral.agency,
        earnings,
      })
    }

    return mappedList
  }

  // Who may create what:
  //   - agent links (they make the invitee an agent): superagents and admins;
  //   - a rakeback share for the invitee: up to the creator's own share (an
  //     admin up to 100%), so nobody can hand out more than they get;
  //   - commission: a percentage, 0-100.
  async createLink(userId, rakeback, commission, reusable, type) {
    const creator = await User.findOne({ where: { id: userId } });

    if (!creator) {
      throw AppError.notFound('User not found');
    }

    const isAdmin = creator.role_id === ADMIN_ROLE_ID;

    if (type === 'agent' && !isAdmin && creator.role_id !== SUPERAGENT_ROLE_ID) {
      throw AppError.forbidden('Only superagents can invite agents');
    }

    const requestedRakeback = Number(rakeback) || 0;
    const maxRakeback = isAdmin ? MAX_PERCENT : Math.min(Number(creator.rakeback) || 0, MAX_PERCENT);

    if (requestedRakeback < 0 || requestedRakeback > maxRakeback) {
      throw AppError.badRequest(`Rakeback must be between 0 and ${maxRakeback}`);
    }

    const requestedCommission = Number(commission) || 0;
    if (requestedCommission < 0 || requestedCommission > MAX_PERCENT) {
      throw AppError.badRequest(`Commission must be between 0 and ${MAX_PERCENT}`);
    }

    return await ReffererLink.create({
      user_id: userId,
      reusable,
      rakeback: requestedRakeback,
      commission: requestedCommission,
      type
    });
  }

}


let Refferals = new RefferalsController();

module.exports = Refferals;
