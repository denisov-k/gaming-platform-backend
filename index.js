const Config = require('./services/Config').init();
const Storage = require('./services/Storage');
const express = require('express');
const app = express();
const listenWallet = require('./controllers/Wallet');
const cors = require('cors');
const cookieParser = require("cookie-parser");
const { requireAuth, requireAdmin, errorHandler } = require("./middleware");
const Audit = require("./services/Audit");

const swaggerUI = require("swagger-ui-express");
const swaggerSpec = require("./swagger.json")

const allowedOrigins = Config['http']['corsOrigins'] || [];
const corsConfig = {
  origin(origin, callback) {
    if (!origin || allowedOrigins.length === 0 || allowedOrigins.includes(origin)) {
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

app.use(express.json());
app.use(express.urlencoded({extended: false}));
app.use(cookieParser());
app.use((req, _res, next) => {
  Audit.log('http.request', req);
  next();
});

const server = require('http').createServer(app);

const httpPort = normalizePort(Config['http']['port'] || process.env.PORT || '3000');

app.use("/auth", require("./routes/auth"));
app.use("/api", require("./routes/api"));
app.use("/health", require("./routes/health"));
app.use("/api-docs", swaggerUI.serve, swaggerUI.setup(swaggerSpec));

app.use("/games", requireAuth, require("./routes/games"));
app.use("/transactions", requireAuth, require("./routes/transactions"));
app.use("/refs", requireAuth, require("./routes/refferals"));
app.use("/tasks", requireAuth, require("./routes/tasks"));
app.use("/items", requireAuth, require("./routes/items"));
app.use("/admin", requireAuth, requireAdmin, require("./routes/admin"));

app.use(errorHandler);


async function start() {

  await Storage.setup();
  Audit.log('app.storage.ready', null, {
    environment: process.env.NODE_ENV || 'development',
    port: httpPort
  });
  console.log('Postgres connected');

  server.listen(httpPort, function () {
    Audit.log('app.http.started', null, { port: httpPort });
    console.log(`HTTP server started on port ${httpPort}`)
  });

  listenWallet().catch((error) => {
    Audit.log('wallet.listener.crashed', null, { error: error.message || String(error) });
    console.error(error);
  });
  console.log('Transaction processing is activated')
}

start().catch((error) => {
  Audit.log('app.start.failed', null, { error: error.message || String(error) });
  console.error(error);
  process.exit(1);
});

function normalizePort(val) {
  let port = parseInt(val, 10);

  if (isNaN(port)) {
    // named pipe
    return val;
  }

  if (port >= 0) {
    // port number
    return port;
  }

  return false;
}
