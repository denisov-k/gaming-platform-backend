async function initial() {
  const devMode = process.env.NODE_ENV === 'development';

  const Role = this.role;
  const Task = this.task;
  const User = this.user;
  const Game = this.game;
  const GameLink = this.gameLink;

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
    link: "https://t.me/",
    reward: 30,
    type: 'telegram'
  });
  await Task.create({
    name: "Join on Instagram",
    link: "https://instagram.com",
    reward: 10,
    type: 'instagram'
  });
  await Task.create({
    name: "Follow on X",
    link: "https://x.com",
    reward: 20,
    type: 'x'
  });

  await User.create({
    name: "admin",
    email: "admin@admin.com",
    role_id: 3
  });

  await Game.create({
    name: "Titan Auction",
    description: "",
    preview: "",
  });
  await Game.create({
    name: "Tic Tac Toe",
    description: "",
    preview: "",
  });

  await GameLink.create({
    game_id: 1,
    value: 'https://' + (devMode ? 'localhost:8081' : 'auction.testtty.ru')
  });
  await GameLink.create({
    game_id: 2,
    value: 'https://' + (devMode ? 'localhost:8082' : 'tictactoe.testtty.ru')
  });
}

module.exports = initial;
