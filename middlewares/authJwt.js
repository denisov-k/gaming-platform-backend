const jwt = require("jsonwebtoken");
const Config = require("../services/Config").data["auth"];

identify = (req, res, next) => {
  let token = req.cookies["session"];

  if (!token) {
    return next();
  }

  jwt.verify(token,
    Config.secret,
    (err, decoded) => {
      if (!err) {
        req.userId = decoded.id;
      }

      next();
    });
}

verifyToken = (req, res, next) => {
  let token = req.cookies["session"];

  if (!token) {
    return res.status(403).send({
      message: "No token provided!"
    });
  }

  jwt.verify(token,
    Config.secret,
    (err, decoded) => {
      if (err) {
        return res.status(401).send({
          message: "Unauthorized!",
        });
      }
      req.userId = decoded.id;
      next();
    });
};

const authJwt = {
  verifyToken,
  identify,
};
module.exports = authJwt;