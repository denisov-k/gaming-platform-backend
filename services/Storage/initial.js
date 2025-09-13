async function initial() {
  const Role = this.role;
  const Task = this.task;
  const User = this.user;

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

}

module.exports = initial;
