const {Sequelize, Op} = require("sequelize");
const Storage = require("../../services/Storage");
const User = Storage.db.user;
const Role = Storage.db.role;
const AppError = require("../../services/HttpError");

class UsersController {

  async getList(offset, limit) {
    return await User.findAll();
  }

  async update(userId, name, password, referrerId, rakeback, agency, roleId) {
    const user = await User.findOne({
      where: {
        id: userId,
      }
    })

    if (!user)
      throw AppError.notFound('User not found');

    if (roleId)
      user.role_id = roleId;
    if (name)
      user.name = name;
    if (agency)
      user.agency = agency;
    if (rakeback)
      user.rakeback = rakeback;
    if (referrerId)
      user.referrer_id = referrerId;

    await user.save();

    return user
  }

}


let Users = new UsersController();

module.exports = Users;
