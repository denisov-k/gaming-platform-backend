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
}

module.exports = initial;
