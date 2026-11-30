const express = require('express');
const cors = require('cors');
const cookieParser = require("cookie-parser");
const swaggerUI = require("swagger-ui-express");
const swaggerSpec = require("./swagger.json");
const Config = require('./services/Config').data;
const { requireAuth, requireAdmin, errorHandler } = require("./middleware");
const Audit = require("./services/Audit");

function isOriginAllowed(origin, allowedOrigins) {
  if (!origin || allowedOrigins.length === 0) {
    return true;
  }

  return allowedOrigins.some((allowedOrigin) => {
    if (allowedOrigin === origin) {
      return true;
    }

    if (!allowedOrigin.includes('*')) {
      return false;
    }

    const wildcardPattern = allowedOrigin
      .replace(/[.+?^${}()|[\]\\]/g, '\\$&')
      .replace(/\*/g, '.*');

    return new RegExp(`^${wildcardPattern}$`).test(origin);
  });
}

function createApp() {
  const app = express();
  const allowedOrigins = Config['http']['corsOrigins'] || [];
  const corsConfig = {
    origin(origin, callback) {
      if (isOriginAllowed(origin, allowedOrigins)) {
        callback(null, true);
        return;
      }

      callback(new Error('Origin is not allowed by CORS'));
    },
    credentials: true,
    exposedHeaders: ['set-cookie'],
  };

  app.set('trust proxy', ['loopback', 'linklocal', 'uniquelocal']);
  app.use(cors(corsConfig));
  app.options('*', cors(corsConfig));

  // The raw body is kept for providers' webhook signatures (routes/webhooks).
  app.use(express.json({ verify: (req, _res, buf) => { req.rawBody = buf; } }));
  app.use(express.urlencoded({extended: false}));
  app.use(cookieParser());
  app.use((req, _res, next) => {
    Audit.log('http.request', req);
    next();
  });

  app.use("/auth", require("./routes/auth"));
  app.use("/api", require("./routes/api"));
  app.use("/health", require("./routes/health"));
  app.use("/webhooks", require("./routes/webhooks"));
  app.use("/media", require("./routes/media"));
  app.use("/api-docs", swaggerUI.serve, swaggerUI.setup(swaggerSpec));

  app.use("/games", requireAuth, require("./routes/games"));
  app.use("/transactions", requireAuth, require("./routes/transactions"));
  app.use("/refs", requireAuth, require("./routes/refferals"));
  app.use("/tasks", requireAuth, require("./routes/tasks"));
  app.use("/promo", requireAuth, require("./routes/promo"));
  app.use("/analytics", requireAuth, require("./routes/analytics"));
  app.use("/items", requireAuth, require("./routes/items"));
  app.use("/admin", requireAuth, requireAdmin, require("./routes/admin"));

  app.use(errorHandler);

  return app;
}

module.exports = {
  createApp
};
