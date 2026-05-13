const Storage = require("../../services/Storage");
const User = Storage.db.user;
const Session = Storage.db.session;
const Wallet = Storage.db.wallet;
const Role = Storage.db.role;
const ReferrerLink = Storage.db.referrerLink;

const Transactions = require("../Transactions");

//const Config = require('../../services/Config').data['auth'];
const tgSecret = require('../../services/Config').data['telegram']['secret'];

const bcrypt = require("bcryptjs");
const { randomBytes } = require('crypto');
const { validate } = require('@tma.js/init-data-node');
const { z } = require('zod');
const Audit = require('../../services/Audit');
const AppError = require('../../services/HttpError');
const { isSecureCookiesEnabled, buildSessionCookieOptions, buildSessionCookieClearOptions } = require('../../services/auth-cookies');

const signUpSchema = z.object({
  email: z.string().email('Invalid email address'),
  password: z
    .string()
    .min(8, 'Password must be at least 8 characters')
    .regex(/[A-Z]/, 'Password must contain at least one uppercase letter')
    .regex(/[a-z]/, 'Password must contain at least one lowercase letter')
    .regex(/[0-9]/, 'Password must contain at least one number'),
  name: z.string().optional(),
  referrerId: z.string().optional().nullable(),
  referrerLinkId: z.string().optional().nullable(),
})

const signInSchema = z.object({
  email: z.string().email('Invalid email address'),
  password: z.string().min(1, 'Password is required')
})

class AuthController {

  async signUp(req, res) {
    const { email, password, name, referrerId, referrerLinkId } = req.body;

    const existingUser = await User.findOne({
      where: { email }
    });

    if (existingUser) {
      throw AppError.conflict('Email already registered');
    }

    let referrer = {};
    let referrerLink = {};
    let roleId = 1;
    let rakeback = 0;
    let rakebackLimit = 0;

    if (referrerLinkId) {
      referrerLink = await getReferrerLinkById(referrerLinkId);
    }

    if (referrerLink.id) {
      if (!referrerLink.reusable && referrerLink.activations >= 1) {
        throw AppError.conflict('Referral link already used');
      }

      referrer = await getReferrerById(referrerLink.user_id);
      rakeback = referrerLink.rakeback;
      rakebackLimit = referrerLink.commission;
    } else {
      referrer = await getReferrerById(referrerId);
    }

    if (referrerLink.type === 'agent') {
      roleId = 4;
    }

    const salt = await bcrypt.genSalt(10);
    const passwordHash = await bcrypt.hash(password, salt);

    const user = await createUser({
      email,
      password_hash: passwordHash,
      name,
      referrer_id: referrer.id,
      role_id: roleId,
      rakeback,
      limit: rakebackLimit
    });

    if (referrerLink.id) {
      referrerLink.activations = referrerLink.activations + 1;
      await referrerLink.save();
    }

    await createSessionAndSetCookie(req, res, user);
    Audit.log('auth.sign_up.success', req, { createdUserId: user.id });

    return res.json({
      id: user.id,
      email: user.email,
      name: user.name,
      telegram_id: user.telegram_id,
      balance: user.balance
    });
  }

  async signIn(req, res) {
    const { email, password } = req.body;

    const user = await User.findOne({
      where: { email },
      include: Role
    });

    if (!user) {
      throw AppError.unauthorized('User with the specified email does not exist');
    }

    if (!user.password_hash) {
      Audit.log('auth.password_missing', req, { authenticatedUserId: user.id });
      throw AppError.unauthorized('Password sign-in is not available for this account');
    }

    const isValid = await bcrypt.compare(password, user.password_hash);
    if (!isValid) {
      throw AppError.unauthorized('Invalid credentials');
    }

    await createSessionAndSetCookie(req, res, user);
    Audit.log('auth.sign_in.success', req, { authenticatedUserId: user.id });

    return res.json({
      id: user.id,
      email: user.email,
      name: user.name,
      telegram_id: user.telegram_id,
      balance: user.balance,
      role: user.role.name
    });
  }

  async identify(req, res) {
    const session = await getActiveSession(req, res);

    if (!session) {
      return res.json(null);
    }

    const wallet = await Wallet.findOne({
      where: {
        user_id: session.user.id
      },
      order: [
        ['id', 'DESC']
      ]
    });

    return res.json({
      id: session.user.id,
      email: session.user.email,
      name: session.user.name,
      photo_url: session.user.photo_url,
      telegram_id: session.user.telegram_id,
      role: session.user.role.name,
      rakeback: session.user.rakeback,
      agency: session.user.agency,
      balance: session.user.balance || 0,
      unclaimed_balance: session.user.unclaimed_balance || 0,
      wallet
    });
  }

  async balance(req, res) {
    const session = await getActiveSession(req, res);

    if (!session) {
      return res.json(null);
    }

    return res.json({
      balance: session.user.balance || 0,
      unclaimed_balance: session.user.unclaimed_balance || 0,
    });
  }

  async telegram(req, res) {
    const tgDataString = req.body.tgData;
    try {
      validate(tgDataString, tgSecret);
    } catch (_error) {
      throw AppError.unauthorized('Invalid Telegram auth payload');
    }

    let tgDataRaw = new URLSearchParams(tgDataString);
    const tgData = Object.fromEntries(tgDataRaw.entries());
    const tgUser = JSON.parse(tgData.user);

    let user = await User.findOne({
      where: {
        telegram_id: tgUser.id
      }
    });


    if (!user) {
      user = await createUser({
        telegram_id: tgUser.id,
        name: `${tgUser.first_name} ${tgUser.last_name}`,
        photo_url: tgUser.photo_url,
        referrer_id: 1,
      })
    }

    await createSessionAndSetCookie(req, res, user);
    Audit.log('auth.telegram.success', req, { authenticatedUserId: user.id });

    return res.json({
      id: user.id,
      email: user.email,
      name: user.name,
      telegram_id: user.telegram_id
    })
  }

  async signOut(req, res) {
    if (req.session?.token) {
      await Session.update(
        {
          expires_at: new Date(),
        },
        {
          where: { token: req.session.token }
        }
      );

      res.clearCookie('session', buildSessionCookieClearOptions(isSecureCookiesEnabled(req)));
    }

    Audit.log('auth.sign_out.success', req);
    return res.json({ message: 'Signed out successfully' });
  }

}

async function createUser(data) {
  const user = await User.create(data);

  await Transactions.increase(user.id, 100, 'registration', {}, true);

  return User.findOne({
    where: {
      id: user.id
    }
  });
}

async function getActiveSession(req, res) {
  const session = await Session.findOne({
    where: { token: req.session.token },
    include: { model: User, include: Role }
  });

  if (!session || session.expires_at < new Date()) {
    res.clearCookie('session', buildSessionCookieClearOptions(isSecureCookiesEnabled(req)));
    return null;
  }

  return session;
}

async function getReferrerById(id = 1) {
  return await User.findOne({
    where: {
      id
    }
  }) || {};
}

async function getRoleById(id) {
  return await Role.findOne({
    where: {
      id
    }
  }) || {};
}

async function getReferrerLinkById(id) {
  return await ReferrerLink.findOne({
    where: {
      id
    }
  });
}

async function createSessionAndSetCookie(req, res, user) {
  const token = randomBytes(32).toString('hex')
  const expiresAt = new Date()
  expiresAt.setDate(expiresAt.getDate() + 7)
  const secureCookies = isSecureCookiesEnabled(req);

  await Session.create({
    token,
    user_id: user.id,
    expires_at: expiresAt
  })

  return res.cookie('session', token, buildSessionCookieOptions(expiresAt, secureCookies))
}

let Auth = new AuthController();

module.exports = Auth;
module.exports.schemas = {
  signUpSchema,
  signInSchema
};
