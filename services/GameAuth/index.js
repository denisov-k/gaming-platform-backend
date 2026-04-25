const jwt = require('jsonwebtoken');
const Config = require('../Config').data;
const Storage = require('../Storage');

const ISSUER = 'gaming-platform';

function createToken(session, user) {
  return jwt.sign(
    {
      type: 'game',
      userId: user.id,
      sessionId: session.id,
      roleId: user.role_id
    },
    Config.api.secret,
    {
      issuer: ISSUER,
      expiresIn: '15m'
    }
  );
}

async function resolveToken(token) {
  const payload = jwt.verify(token, Config.api.secret, {
    issuer: ISSUER
  });

  if (payload.type !== 'game') {
    throw new Error('Invalid token type');
  }

  const session = await Storage.db.session.findOne({
    where: {
      id: payload.sessionId,
      user_id: payload.userId
    }
  });

  if (!session || session.expires_at < new Date()) {
    throw new Error('Session expired');
  }

  const user = await Storage.db.user.findOne({
    where: {
      id: payload.userId
    }
  });

  if (!user) {
    throw new Error('User not found');
  }

  return { payload, session, user };
}

module.exports = {
  createToken,
  resolveToken
};
