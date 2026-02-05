const Config = require('./services/Config').init();
const Storage = require('./services/Storage');
const express = require('express');
const app = express();
const listenWallet = require('./controllers/Wallet');
const cors = require('cors');
const cookieParser = require("cookie-parser");
const { requireAuth } = require("./middleware");

const swaggerUI = require("swagger-ui-express");
const swaggerSpec = require("./swagger.json")

const corsConfig = {
  origin: true,
  credentials: true,
  exposedHeaders: ['set-cookie'],
};

app.set('trust proxy', ['loopback', 'linklocal', 'uniquelocal']);
app.use(cors(corsConfig));
app.options('*', cors(corsConfig));

app.use(express.json());
app.use(express.urlencoded({extended: false}));
app.use(cookieParser());

const server = require('http').createServer(app);

const httpPort = normalizePort(Config['http']['port'] || process.env.PORT || '3000');

app.use("/auth", require("./routes/auth"));
app.use("/api", require("./routes/api"));
app.use("/api-docs", swaggerUI.serve, swaggerUI.setup(swaggerSpec));

app.use("/games", requireAuth, require("./routes/games"));
app.use("/transactions", requireAuth, require("./routes/transactions"));
app.use("/refs", requireAuth, require("./routes/refferals"));
app.use("/tasks", requireAuth, require("./routes/tasks"));
app.use("/items", requireAuth, require("./routes/items"));
app.use("/admin", requireAuth, require("./routes/admin"));


async function start() {

  await Storage.setup();
  console.log('Postgres connected');

  app.listen(httpPort, function () {
    console.log('Socket-server started')
  });

  listenWallet();
  console.log('Transaction processing is activated')
}

start().then(() => {});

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
