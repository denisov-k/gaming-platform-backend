const Storage = require("../../services/Storage");
const User = Storage.db.user;

const Config = require('../../services/Config').data['auth'];
const tgSecret = require('../../services/Config').data['telegram']['secret'];
const tokenExpiresIn = 86400; // 24 hours

const jwt = require("jsonwebtoken");
const bcrypt = require("bcryptjs");
const { validate } = require('@tma.js/init-data-node');

class AuthController {

  async signup(req, res) {
    let user = await User.findOne({
      where: {
        address: req.body.address,
        publicKey: req.body.publicKey
      }
    });

    if (!user)
      user = await User.create({
        address: req.body.address,
        publicKey: req.body.publicKey,
        chain: req.body.chain,
        walletStateInit: req.body.walletStateInit,
      })

    const token = signPayload({ id: user.id });

    res.status(200)
      .setHeader("set-cookie", [
        `session=${token}; Path=/; Max-Age=${tokenExpiresIn}`,
      ])
      .send({
        id: user.id,
        accessToken: token
      });
  }

  async identify(req, res) {
    const userId = req.userId;

    if (!userId) {
      return res.status(401).send("unauthorized")
    }

    let user = await User.findOne({
      where: {
        id: userId
      }
    })

    if (!user) {
      return res.status(404).send({ message: "User Not found." });
    }

    let balance = await Storage.transaction.getTotal(userId);

    res.json({ id: userId, name: user.name, wallet: user.wallet, balance });

  }

  async telegram(body) {
    validate(body.tgData, tgSecret);

    let tgDataRaw = new URLSearchParams(body.tgData);
    const tgData = Object.fromEntries(tgDataRaw.entries());
    const tgUser = JSON.parse(tgData.user);

    let user = await User.findOne({
      where: {
        telegram_id: tgUser.id
      }
    });
    let isNew = false;

    if (!user) {
      let referralId = tgData['start_param'] || 1;
      let referral = await User.findOne({
        where: {
          id: referralId
        }
      });
      if (!referral)
        referralId = 1;


      user = await User.create({
        telegram_id: tgUser.id,
        first_name: tgUser.first_name,
        last_name: tgUser.last_name,
        referral_id: referralId
      })
      user.referral = referral;
      isNew = true;
    }

    const token = signPayload({ id: user.id });

    return { user, cookie: `session=${token}; Path=/; Max-Age=${tokenExpiresIn}`, isNew };
  }
}

function signPayload(payload) {
  return jwt.sign(payload,
    Config.secret,
    {
      algorithm: 'HS256',
      allowInsecureKeySizes: true,
      tokenExpiresIn,
    });
}

let Auth = new AuthController();

module.exports = Auth;