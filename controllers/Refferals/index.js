const { Op } = require("sequelize");
const Storage = require("../../services/Storage");
const User = Storage.db.user;
const ReffererLink = Storage.db.referrerLink;
const Transaction = Storage.db.transaction;
const Money = require("../../services/Money");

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

  async createLink(userId, rakeback, commission, reusable, type) {
    return await ReffererLink.create({
      user_id: userId,
      reusable,
      rakeback,
      commission,
      type
    });
  }

}


let Refferals = new RefferalsController();

module.exports = Refferals;
