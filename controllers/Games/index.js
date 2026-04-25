const Storage = require("../../services/Storage");
const Game = Storage.db.game;
const GameLink = Storage.db.gameLink;
const AppError = require("../../services/HttpError");

class GameController {

  async getList() {
    const games = await Game.findAll({
      order: [['id', 'ASC']]
    });

    return games.map(({ id, name, description, preview }) => {
      return {
        id, name, description, preview
      }
    });
  }

  async getLink(id) {
    const link = await GameLink.findOne({
      where: {
        game_id: id,
      }
    });

    if (!link)
      throw AppError.notFound('Game with specified ID does not exist');

    return link.value
  }

}

module.exports = new GameController();
