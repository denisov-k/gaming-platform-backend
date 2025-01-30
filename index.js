const Config = require('./services/Config').init();
const Storage = require('./services/Storage');
const express = require('express');
const app = express();
const cors = require('cors');
const cookieParser = require("cookie-parser");
const { authJwt } = require("./middlewares");

const corsConfig = {
  origin: true,
  credentials: true,
  exposedHeaders: ['set-cookie']
};

app.set('trust proxy', ['loopback', 'linklocal', 'uniquelocal']);
app.use(cors(corsConfig));
app.options('*', cors(corsConfig));

app.use(express.json());
app.use(express.urlencoded({extended: false}));
app.use(cookieParser());

const server = require('http').createServer(app);

const httpPort = normalizePort(Config['http']['port'] || process.env.PORT || '3000');

app.use(authJwt.identify);

app.use("/auth", require("./routes/auth"));
app.use("/transactions", authJwt.verifyToken, require("./routes/transactions"));

async function start() {

  await Storage.setup();
  console.log('Postgres connected');

  app.listen(httpPort, function () {
    console.log('Socket-server started')
  });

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