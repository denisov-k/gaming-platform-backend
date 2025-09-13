const Storage = require("../services/Storage");
const User = Storage.db.user;
const Session = Storage.db.session;

const requireAuth = async (req, res, next) => {

    const token = req.cookies.session

    if (!token) {
      res.status(401).json({ error: 'Authentication required' })
      return
    }

    const session = await Session.findOne({
      where: { token },
      include: { model: User }
    })

    if (!session) {
      res.clearCookie('session')
      res.status(401).json({ error: 'Invalid session' })
      return
    }

    if (session.expires_at < new Date()) {
      // await Session.destroy({ where: { id: session.id } })
      res.clearCookie('session')
      res.status(401).json({ error: 'Session expired' })
      return
    }

    req.user = {
      id: session.user.id,
      email: session.user.email,
      role_id: session.user.role_id
      //name: session.user.name
    }

    req.session = {
      id: session.id,
      token: session.token
    }

    return next()

}

const requireAdmin = async (req, res, next) => {

  if (!req.user) {
    res.status(401).json({ error: 'Authentication required' })
    return
  }

  if (!req.user.role_id !== 3) {
    res.status(500).json({ error: 'Not allowed' })
    return
  }

  return next()
}

module.exports = { requireAuth, requireAdmin };
