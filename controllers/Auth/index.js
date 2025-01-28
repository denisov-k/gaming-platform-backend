const Storage = require("../Storage");
const User = Storage.db.user;

const Config = require('../../config').data['auth'];

const jwt = require("jsonwebtoken");
const bcrypt = require("bcryptjs");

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

    const expiresIn = 86400; // 24 hours

    const token = jwt.sign({ id: user.id },
      Config.secret,
      {
        algorithm: 'HS256',
        allowInsecureKeySizes: true,
        expiresIn,
      });

    res.status(200)
      .setHeader("set-cookie", [
        `session=${token}; Path=/; Max-Age=${expiresIn}`,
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
    let winsCount = await Storage.match.getTotal(userId);

    res.json({ id: userId, name: user.name, wallet: user.wallet, balance, winsCount });

  }
}

let Auth = new AuthController();

module.exports = Auth;