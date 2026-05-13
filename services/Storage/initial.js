const bcrypt = require('bcryptjs');

async function initial(options = {}) {
  const devMode = process.env.NODE_ENV === 'development';
  const force = Boolean(options.force);

  const Role = this.role;
  const Task = this.task;
  const User = this.user;
  const Game = this.game;
  const GameLink = this.gameLink;

  if (!force) {
    const hasRoles = await Role.count();
    const hasTasks = await Task.count();
    const hasGames = await Game.count();

    if (hasRoles || hasTasks || hasGames) {
      return;
    }
  }

  await Role.create({
    id: 1,
    name: "user"
  });
  await Role.create({
    id: 2,
    name: "moderator"
  });
  await Role.create({
    id: 3,
    name: "admin"
  });
  await Role.create({
    id: 4,
    name: "agent"
  });
  await Role.create({
    id: 5,
    name: "superagent"
  });

  await Task.create({
    name: "Subscribe on Telegram",
    link: "https://t.me/kepka_tv",
    reward: 100,
    type: 'telegram'
  });
  await Task.create({
    name: "Join in Chat",
    link: "https://t.me/chat_kepka",
    reward: 100,
    type: 'telegram'
  });
  await Task.create({
    name: "Follow on Youtube",
    link: "https://youtube.com/channel/UCuRhjf4SOUDv98Wli3EkXcw",
    reward: 100,
    type: 'youtube'
  });

  await seedAdminUser(User);


  await Game.create({
    name: "Crash",
    description: "",
    preview: "",
  });
  await Game.create({
    name: "Titan Auction",
    description: "Делайте ставки и выигрывайте уникальные NFT. Создавайте коллекции и делитесь ими с друзьями",
    preview: "",
  });
  await Game.create({
    name: "Tic Tac Toe",
    description: "Крестики-нолики со ставками",
    preview: "",
  });
  await Game.create({
    name: "Caps Collection",
    description: "",
    preview: "",
  });


  await GameLink.create({
    game_id: 3,
    value: 'https://' + (devMode ? 'localhost:8081/#/' : 'tictactoe.testtty.ru/#/'),
  });
  await GameLink.create({
    game_id: 2,
    value: 'https://' + (devMode ? 'localhost:8082' : 'auction.testtty.ru')
  });
  await GameLink.create({
    game_id: 1,
    value: 'https://' + (devMode ? 'localhost:8084' : 'crash.testtty.ru/play')
  });
  await GameLink.create({
    game_id: 4,
    value: 'https://playcaps.ru/ru/caps/collections'
  });
}

module.exports = initial;

async function seedAdminUser(User) {
  const env = process.env.NODE_ENV || 'development';
  const email = process.env.SEED_ADMIN_EMAIL || 'admin@admin.com';
  const password = process.env.SEED_ADMIN_PASSWORD || (env === 'test' ? 'Admin12345' : null);

  if (!password) {
    return;
  }

  const passwordHash = await bcrypt.hash(password, 10);

  await User.create({
    name: "admin",
    email,
    password_hash: passwordHash,
    role_id: 3
  });
}
