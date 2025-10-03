const Storage = require("../../services/Storage");
const Item = Storage.db.item;

class ItemsController {

  async getList(userId) {
    return [];
  }
}

module.exports = new ItemsController();
