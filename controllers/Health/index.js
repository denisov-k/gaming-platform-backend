const Storage = require("../../services/Storage");

class HealthController {
  constructor() {
    this.startedAt = new Date();
  }

  async getLiveStatus() {
    return {
      status: 'ok',
      uptime: Math.round(process.uptime()),
      startedAt: this.startedAt.toISOString()
    };
  }

  async getReadyStatus() {
    await Storage.db.sequelize.authenticate();

    return {
      status: 'ready',
      uptime: Math.round(process.uptime()),
      startedAt: this.startedAt.toISOString(),
      database: 'ok'
    };
  }
}

module.exports = new HealthController();
