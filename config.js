const fs = require('fs');

let ENV_CURRENT = process.env.NODE_ENV;
let BASE_PATH = './configs/{env}.json';

let Config = {
  data: null,
  rev: 'n/a',
  init() {
    this.data = this._loadEnv(ENV_CURRENT);

    return this.data;
  },
  _loadEnv(env) {
    const file = fs.readFileSync(BASE_PATH.replace('{env}', env), 'utf8');

    return JSON.parse(file);
  }
};

module.exports = Config;