async function initial() {
  const Role = this.role;

  Role.create({
    id: 1,
    name: "user"
  });
  Role.create({
    id: 2,
    name: "moderator"
  });
  Role.create({
    id: 3,
    name: "admin"
  });
  Role.create({
    id: 4,
    name: "agent"
  });
  Role.create({
    id: 5,
    name: "superagent"
  });

  const Task = this.task;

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
}

module.exports = initial;
