const Storage = require("../../services/Storage");
const User = Storage.db.user;
const Session = Storage.db.session;
const Wallet = Storage.db.wallet;
const Role = Storage.db.role;

// Role 1 is 'user', 4 is 'agent' (see services/Storage/initial.js).
const DEFAULT_ROLE_ID = 1;
const AGENT_ROLE_ID = 4;
// Rakeback is a percentage of the rake: never more than all of it.
const MAX_RAKEBACK_PERCENT = 100;
const DEFAULT_ROLE_NAME = 'user';
const ReferrerLink = Storage.db.referrerLink;
const { Op, Sequelize } = require('sequelize');

const Transactions = require("../Transactions");

const Config = require('../../services/Config').data;
const tgSecret = require('../../services/Config').data['telegram']['secret'];

const bcrypt = require("bcryptjs");
const { randomBytes } = require('crypto');
const { validate } = require('@tma.js/init-data-node');
const { z } = require('zod');
const Audit = require('../../services/Audit');
const AppError = require('../../services/HttpError');
const { isSecureCookiesEnabled, buildSessionCookieOptions, buildSessionCookieClearOptions } = require('../../services/auth-cookies');
const { failureCounter } = require('../../middleware/rateLimit');

// Wrong passwords per email, from any address: guessing one account's
// password from many addresses stops here.
const failedSignIns = failureCounter({
  windowMs: Math.max(1, Number(Config.auth.failedSignInWindowMinutes) || 15) * 60_000,
  max: Math.max(1, Number(Config.auth.failedSignInLimit) || 5),
});

// One answer for an unknown email, an account without a password and a wrong
// password, so the answer does not tell which emails are registered.
const INVALID_CREDENTIALS = 'Invalid email or password';

// Compared against when there is no hash to check, so an unknown email takes
// as long to answer as a wrong password.
let dummyPasswordHash = null;
function getDummyPasswordHash() {
  if (!dummyPasswordHash) {
    dummyPasswordHash = bcrypt.hashSync(randomBytes(16).toString('hex'), 10);
  }
  return dummyPasswordHash;
}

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
    if (!Config.auth.emailSignUp) {
      throw AppError.forbidden('Sign-up by email is closed. Open the app in Telegram.');
    }

    const { email, password, name, referrerId, referrerLinkId } = req.body;

    const existingUser = await User.findOne({
      where: { email }
    });

    if (existingUser) {
      throw AppError.conflict('Email already registered');
    }

    const referral = await resolveReferral({ referrerId, referrerLinkId });

    const salt = await bcrypt.genSalt(10);
    const passwordHash = await bcrypt.hash(password, salt);

    const user = await createUser({
      email,
      password_hash: passwordHash,
      name,
      referrer_id: referral.referrerId,
      role_id: referral.roleId,
      rakeback: referral.rakeback,
    }, referral.link);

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
    const attemptKey = String(email).trim().toLowerCase();

    const retryAfter = failedSignIns.blockedFor(attemptKey);
    if (retryAfter) {
      res.set('Retry-After', String(retryAfter));
      Audit.log('auth.sign_in.blocked', req, { email: attemptKey });
      throw AppError.tooManyRequests('Too many failed attempts. Please try again later.');
    }

    const user = await User.findOne({
      where: { email },
      include: Role
    });

    const isValid = await bcrypt.compare(password, user?.password_hash || getDummyPasswordHash());

    if (!user || !user.password_hash || !isValid) {
      failedSignIns.fail(attemptKey);

      if (user && !user.password_hash) {
        Audit.log('auth.password_missing', req, { authenticatedUserId: user.id });
      }

      throw AppError.unauthorized(INVALID_CREDENTIALS);
    }

    failedSignIns.reset(attemptKey);
    await createSessionAndSetCookie(req, res, user);
    Audit.log('auth.sign_in.success', req, { authenticatedUserId: user.id });

    return res.json({
      id: user.id,
      email: user.email,
      name: user.name,
      telegram_id: user.telegram_id,
      balance: user.balance,
      role: user.role?.name || DEFAULT_ROLE_NAME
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
      // Accounts created before roles were assigned on Telegram sign-in may
      // have none; they are regular users.
      role: session.user.role?.name || DEFAULT_ROLE_NAME,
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

    const telegramName = buildTelegramName(tgUser);
    const telegramUsername = typeof tgUser.username === 'string' && /^[A-Za-z0-9_]{4,32}$/.test(tgUser.username) ? tgUser.username : null;

    if (!user) {
      // The invite comes in start_param ("?startapp=..." of the link), which
      // is part of the signed init data: "<user id>" for a player's invite,
      // "x<link id>" for a referral link, and a traffic source tag.
      const startParam = parseStartParam(tgData.start_param);
      const referral = await resolveReferral(startParam);

      user = await createUser({
        telegram_id: tgUser.id,
        source: startParam.source || null,
        ad_campaign_id: startParam.ad?.campaignId || null,
        ad_banner_id: startParam.ad?.bannerId || null,
        ad_publisher_id: startParam.ad?.publisherId || null,
        name: telegramName,
        telegram_username: telegramUsername,
        photo_url: tgUser.photo_url,
        referrer_id: referral.referrerId,
        role_id: referral.roleId,
        rakeback: referral.rakeback,
        // The bot writes in it (services/Notifier); the profile can change it.
        language: require('../../services/Notifier').languageFor(tgUser.language_code),
      }, referral.link);
    } else if (!user.language) {
      await user.update({ language: require('../../services/Notifier').languageFor(tgUser.language_code) });
    }

    await syncTelegramProfile(user, tgUser);

    await createSessionAndSetCookie(req, res, user);
    Audit.log('auth.telegram.success', req, { authenticatedUserId: user.id });

    return res.json({
      id: user.id,
      email: user.email,
      name: user.name,
      telegram_id: user.telegram_id
    })
  }

  // The app opened in Telegram with a session already in place: the sign-in
  // above does not run, so the name, photo and @username are brought up to
  // date here (a username set after the first sign-in reached us only after a
  // new sign-in before).
  async telegramProfile(req, res) {
    let tgUser;
    try {
      validate(req.body.tgData, tgSecret);
      tgUser = JSON.parse(Object.fromEntries(new URLSearchParams(req.body.tgData).entries()).user);
    } catch (_error) {
      throw AppError.unauthorized('Invalid Telegram auth payload');
    }
    const user = await User.findByPk(req.user.id);
    if (!user || !user.telegram_id || String(user.telegram_id) !== String(tgUser.id)) {
      // Another Telegram account than the signed-in one: leave it alone.
      return res.json({ updated: false });
    }
    return res.json({ updated: await syncTelegramProfile(user, tgUser) });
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

async function createUser(data, referralLink = null) {
  const user = await Storage.db.sequelize.transaction(async (transaction) => {
    await claimReferralLink(referralLink, transaction);
    return User.create(data, { transaction });
  });

  // A sign-up bonus only if one is configured (REGISTRATION_BONUS, default 0):
  // a free withdrawable amount per account invites mass sign-ups.
  const bonus = Number(Config.registrationBonus) || 0;
  if (bonus > 0) {
    await Transactions.increase(user.id, bonus, 'registration', {}, true);
  }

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

// "Name Surname", or whatever part Telegram has; a missing part is never
// written as "undefined".
// Keeps the name, photo and @username in step with the Telegram profile.
// Returns whether anything changed.
async function syncTelegramProfile(user, tgUser) {
  const telegramName = buildTelegramName(tgUser);
  const telegramUsername = typeof tgUser.username === 'string' && /^[A-Za-z0-9_]{4,32}$/.test(tgUser.username) ? tgUser.username : null;
  if (user.name === telegramName && (!tgUser.photo_url || user.photo_url === tgUser.photo_url) && user.telegram_username === telegramUsername) {
    return false;
  }
  await user.update({
    name: telegramName,
    telegram_username: telegramUsername,
    ...(tgUser.photo_url ? { photo_url: tgUser.photo_url } : {}),
  });
  return true;
}

function buildTelegramName(tgUser) {
  const name = [tgUser.first_name, tgUser.last_name]
    .map((part) => String(part || '').trim())
    .filter(Boolean)
    .join(' ');

  return name || (tgUser.username ? `@${tgUser.username}` : 'Player');
}

// start_param of the link the app was opened with ("?startapp=..."):
//   "<user id>"            a player's invite
//   "x<link id>"           a referral link
//   "<source>"             a traffic source tag, e.g. "tgads-nov"
//   "<invite>_<source>"    both, e.g. "x12_tgads-nov"; "_<source>" also works
// A source tag is letters, digits, "-" and "_" (stored in lower case); a tag
// of digits only, or "x" and digits, needs the leading "_".
//
// An ad network's link adds what it knows after "__":
//   "<source>__<campaign id>_<banner id>_<publisher id>"
// e.g. "adsgram-a__80699_1201_4410" (AdsGram fills these in from the macros
// {campaign_id}, {banner_id} and {publisher_id}). The source stays
// "adsgram-a"; the rest is kept for reporting conversions back to the
// network (services/AdConversions). Banner and publisher may be missing.
function parseStartParam(value) {
  const param = String(value || '').trim();
  const combined = /^(x?\d{1,12})?_(.+)$/.exec(param);
  const invite = combined ? (combined[1] || '') : param;
  const result = {};

  if (/^x\d{1,12}$/.test(invite)) {
    result.referrerLinkId = Number(invite.slice(1));
  } else if (/^\d{1,12}$/.test(invite)) {
    result.referrerId = Number(invite);
  }

  const whole = combined ? combined[2] : (result.referrerLinkId || result.referrerId ? '' : param);
  const split = whole.indexOf('__');
  const tag = split > 0 ? whole.slice(0, split) : whole;

  if (/^[A-Za-z0-9_-]{1,64}$/.test(tag)) {
    result.source = tag.toLowerCase();

    if (split > 0) {
      const [campaignId, bannerId, ...publisher] = whole.slice(split + 2).split('_');
      const id = (value) => (/^[A-Za-z0-9-]{1,32}$/.test(value || '') ? value : null);
      // Without a campaign there is nothing to report to.
      if (/^\d{1,16}$/.test(campaignId)) {
        result.ad = { campaignId, bannerId: id(bannerId), publisherId: id(publisher.join('_')) };
      }
    }
  }

  return result;
}

// Who invited a new account and on what terms. Without a valid invite the
// account belongs to user 1. A referral link can be used up; its rakeback
// share is capped (see Refferals.createLink, which checks it on creation).
async function resolveReferral({ referrerId, referrerLinkId } = {}) {
  if (referrerLinkId) {
    const link = await getReferrerLinkById(referrerLinkId);

    if (link) {
      if (!link.reusable && link.activations >= 1) {
        throw AppError.conflict('Referral link already used');
      }

      const referrer = await getReferrerById(link.user_id);

      return {
        referrerId: referrer.id || 1,
        roleId: link.type === 'agent' ? AGENT_ROLE_ID : DEFAULT_ROLE_ID,
        rakeback: Math.min(Math.max(Number(link.rakeback) || 0, 0), MAX_RAKEBACK_PERCENT),
        link,
      };
    }
  }

  const referrer = referrerId ? await getReferrerById(referrerId) : {};

  return {
    referrerId: referrer.id || 1,
    roleId: DEFAULT_ROLE_ID,
    rakeback: 0,
    link: null,
  };
}

// Counts a use of the link in the same transaction as the new account. For
// a one-time link the update only matches while it is unused, so of two
// sign-ups at once exactly one gets it; the other is refused.
async function claimReferralLink(link, transaction) {
  if (!link) {
    return;
  }

  const [claimed] = await ReferrerLink.update(
    { activations: Sequelize.literal('"activations" + 1') },
    {
      where: {
        id: link.id,
        [Op.or]: [{ reusable: true }, { activations: 0 }],
      },
      transaction,
    }
  );

  if (!claimed) {
    throw AppError.conflict('Referral link already used');
  }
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
