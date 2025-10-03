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

const { z, ZodError } = require('zod');
const {Sequelize} = require("sequelize");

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
    try {
      const result = signUpSchema.safeParse(req.body)
      if (!result.success) {
        res.status(400).json({
          error: 'Validation failed',
          details: result.error.errors.map(err => ({
            path: err.path.join('.'),
            message: err.message
          }))
        })
        return
      }

      const { email, password, name, referrerId, referrerLinkId } = result.data

      // Validate input
      if (!email || !password) {
        res.status(400).json({ error: 'Email and password are required' })
        return
      }

      // Check if user exists
      const existingUser = await User.findOne({
        where: { email }
      })

      if (existingUser) {
        return res.status(400).json({ error: 'Email already registered' })
      }

      let referrer = {};
      let referrerLink = {};
      let roleId = 1;
      let rakeback = 0;
      let rakebackLimit = 0;


      if (referrerLinkId)
        referrerLink = await getReferrerLinkById(referrerLinkId);

      if (referrerLink.id) {
        if (!referrerLink.reusable && referrerLink.activations >= 1)
          return res.status(400).json({ error: 'Referral link already used' });

        referrer = await getReferrerById(referrerLink.user_id)
        rakeback = referrerLink.rakeback
        rakebackLimit = referrerLink.commission
      }
      else
        referrer = await getReferrerById(referrerId);


      // const referrerRole = getRoleById(referrer.role_id);
      if (referrerLink.type === 'agent')
        roleId = 4;


      // Hash password
      const salt = await bcrypt.genSalt(10)
      const passwordHash = await bcrypt.hash(password, salt)

      // Create user
      const user = await createUser({
        email,
        password_hash: passwordHash,
        name,
        referrer_id: referrer.id,
        role_id: roleId,
        rakeback,
        limit: rakebackLimit
      })

      if (referrerLink.id) {
        referrerLink.activations = referrerLink.activations + 1;

        referrerLink.save();
      }

      await createSessionAndSetCookie(req, res, user);

      res.json({
        id: user.id,
        email: user.email,
        name: user.name,
        balance: user.balance
      })
    } catch (err) {
      console.error('Sign up error:', err)
      if (err instanceof ZodError) {
        res.status(400).json({
          error: 'Validation failed',
          details: err.errors.map(err => ({
            path: err.path.join('.'),
            message: err.message
          }))
        })
        return
      }
      res.status(500).json({ error: 'Internal server error' })
    }
  }

  async signIn(req, res) {
    try {
      const result = signInSchema.safeParse(req.body)
      if (!result.success) {
        res.status(400).json({
          error: 'Validation failed',
          details: result.error.errors.map(err => ({
            path: err.path.join('.'),
            message: err.message
          }))
        })
        return
      }

      const { email, password } = result.data

      // Validate input
      if (!email || !password) {
        res.status(400).json({ error: 'Email and password are required' })
        return
      }

      // Find user
      const user = await User.findOne({
        where: { email },
        include: Role
      })

      if (!user) {
        res.status(401).json({ error: 'User with the specified email does not exist' })
        return
      }

      if (!user.password_hash) {
        // Hash password
        const salt = await bcrypt.genSalt(10)
        user.password_hash = await bcrypt.hash(password, salt);

        user.save();
      } else {
        // Verify password
        const isValid = await bcrypt.compare(password, user.password_hash)
        if (!isValid) {
          res.status(401).json({ error: 'Invalid credentials' })
          return
        }
      }

      /*await Session.destroy({
        where: { user_id: user.id }
      });*/

      /*await Session.update(
        {
          expires_at: new Date(),
        },
        {
          where: {
            user_id: user.id,
            expires_at: {
              [Sequelize.Op.gt]: Sequelize.literal('NOW()'),
            }
          }
        }
      )*/

      await createSessionAndSetCookie(req, res, user);

      res.json({
        id: user.id,
        email: user.email,
        name: user.name,
        balance: user.balance,
        role: user.role.name
      })
    } catch (err) {
      console.error('Sign in error:', err)
      if (err instanceof ZodError) {
        res.status(400).json({
          error: 'Validation failed',
          details: err.errors.map(err => ({
            path: err.path.join('.'),
            message: err.message
          }))
        })
        return
      }
      res.status(500).json({ error: 'Internal server error' })
    }
  }

  async identify(req, res) {
    try {
      const token = req.cookies.session
      if (!token) {
        res.json({ user: null })
        return
      }

      const session = await Session.findOne({
        where: { token },
        include: { model: User, include: Role }
      })

      if (!session || session.expiresAt < new Date()) {
        res.clearCookie('session')
        res.json({ user: null })
        return
      }

      const wallet = await Wallet.findOne({
        where: {
          user_id: session.user.id
        },
        order: [
          ['id', 'DESC']
        ]
      })

      res.json({
        id: session.user.id,
        email: session.user.email,
        name: session.user.name,
        photo_url: session.user.photo_url,
        role: session.user.role.name,
        rakeback: session.user.rakeback,
        agency: session.user.agency,
        balance: session.user.balance || 0,
        unclaimed_balance: session.user.unclaimed_balance || 0,
        token: token,
        wallet
      })
    } catch (error) {
      console.error('Get current user error:', error)
      res.status(500).json({ error: 'Failed to get current user' })
    }
  }

  async telegram(req, res) {
    const tgDataString = req.body.tgData;

    validate(tgDataString, tgSecret);

    let tgDataRaw = new URLSearchParams(tgDataString);
    const tgData = Object.fromEntries(tgDataRaw.entries());
    const tgUser = JSON.parse(tgData.user);

    let user = await User.findOne({
      where: {
        telegram_id: tgUser.id
      }
    });

    const startParam = tgData['start_param'] || "";
    let referrerLinkId = startParam[0] === 'x' ? startParam.slice(1, startParam.length) : null;
    let referrerId = tgData['start_param'] || 1;

    let referrer = {};
    let referrerLink = {};
    let roleId = 1;
    let rakeback = 0;
    let rakebackLimit = 0;


    if (referrerLinkId)
      referrerLink = await getReferrerLinkById(referrerLinkId);

    if (referrerLink?.id) {
      if (!referrerLink.reusable && referrerLink.activations >= 1)
        return res.status(400).json({ error: 'Referral link already used' });

      referrer = await getReferrerById(referrerLink.user_id)
      rakeback = referrerLink.rakeback
      rakebackLimit = referrerLink.commission
    }
    else
      referrer = await getReferrerById(referrerId);


    // const referrerRole = getRoleById(referrer.role_id);
    if (referrerLink?.type === 'agent')
      roleId = 4;

    if (!user) {
      user = await createUser({
        telegram_id: tgUser.id,
        name: `${tgUser.first_name} ${tgUser.last_name}`,
        photo_url: tgUser.photo_url,
        referrer_id: referrer.id,
        role_id: roleId,
        rakeback,
        limit: rakebackLimit
      })

      if (referrerLink?.id) {
        referrerLink.activations = referrerLink.activations + 1;

        referrerLink.save();
      }
    }

    await createSessionAndSetCookie(req, res, user);

    return res.json({
      id: user.id,
      email: user.email,
      name: user.name
    })
  }

  async signOut(req, res) {
    try {
      const token = req.cookies.session
      if (token) {
        /*await Session.destroy({
          where: { token }
        })*/
        await Session.update(
          {
            expires_at: new Date(),
          },
          {
            where: { token }
          }
        )

        res.clearCookie('session')
      }
      res.json({ message: 'Signed out successfully' })
    } catch (error) {
      console.error('Signout error:', error)
      res.status(500).json({ error: 'Failed to sign out' })
    }
  }
}

async function createUser(data) {
  const user = await User.create(data);

  await Transactions.increase(user.id, 100, 'registration', {}, true);

  return user;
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
  // Create session
  const token = randomBytes(32).toString('hex')
  const expiresAt = new Date()
  expiresAt.setDate(expiresAt.getDate() + 7) // 7 days from now

  await Session.create({
    token,
    user_id: user.id,
    expires_at: expiresAt
  })

  // Set cookie
  return res.cookie('session', token, {
    httpOnly: true,
    secure: true,
    sameSite: 'None',
    expires: expiresAt
  })
}

let Auth = new AuthController();

module.exports = Auth;
