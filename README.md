# Gaming Platform Backend

## Local setup

1. Copy `.env.example` to `.env`.
2. Start PostgreSQL from the sibling `db` project or point the backend to an existing PostgreSQL instance.
3. Install dependencies:

```bash
npm install
```

4. Apply schema changes:

```bash
npm run migrate_dev
npm run sync_dev
```

5. Seed initial data when the database is empty:

```bash
npm run seed_dev
```

6. Start the API:

```bash
npm run dev
```

The default HTTP port is `3000`.

## Environment

The backend now uses `.env` as the single runtime config source. There is no separate `configs/*.json` layer anymore.

The default `.env.example` values are aligned with `../db/docker-compose.yml`.

Required variables:

- `DB_HOST`
- `DB_PORT`
- `DB_NAME`
- `DB_USER`
- `DB_PASSWORD`
- `API_SECRET`
- `TELEGRAM_BOT_TOKEN`
- `TON_MNEMONIC`

Optional runtime flags:

- `DB_AUTO_SYNC=true` enables Sequelize sync during startup
- `DB_SYNC_FORCE=true` recreates the schema during sync
- `DB_RUN_MIGRATIONS=true` applies pending migrations during startup
- `DB_RUN_SEEDS=true` runs seeders during startup
- `SESSION_COOKIE_SECURE=true` forces secure cookies behind HTTPS-only deployments
- `SEED_ADMIN_EMAIL` and `SEED_ADMIN_PASSWORD` seed a password-based admin account during bootstrap

Built-in defaults still exist in code for `development`, `test`, and `production`, but `.env` is the intended place to override them.

Admin seed note:

- In `test`, the default seeded admin credentials remain `admin@admin.com` / `Admin12345`.
- In other environments, an admin user is only seeded when `SEED_ADMIN_PASSWORD` is explicitly provided.

## Database lifecycle

The backend does not mutate the schema automatically on startup unless one of the explicit runtime flags is enabled.

- `npm run migrate_dev` applies pending schema migrations.
- `npm run sync_dev` creates or updates tables.
- `npm run migrate_money_dev` runs the legacy money-column migration entrypoint through the shared migration flow.
- `npm run seed_dev` inserts initial roles, tasks, users and game links when the database is empty.
- `npm run reset_dev` recreates the schema and then seeds it.

Recommended order for an existing development database:

```bash
npm run migrate_dev
npm run sync_dev
```

Recommended order for a brand new local database:

```bash
npm run migrate_dev
npm run sync_dev
npm run seed_dev
```

## Health checks

Use these endpoints after startup or deployment:

- `GET /health/live`
- `GET /health/ready`

`/health/ready` verifies the PostgreSQL connection and is the best quick smoke check after a rollout.

## Tests

Integration tests run against a dedicated PostgreSQL database and refuse to reset any database whose name does not contain `test`.

```bash
npm test
```

By default the suite uses `DB_NAME=platform_test`. Override `DB_HOST`, `DB_PORT`, `DB_USER` and `DB_PASSWORD` if your local test database differs.

## Deployment notes

Suggested production rollout order:

1. Provision or update environment variables.
2. Run `npm ci`.
3. Run `npm run migrate_prod`.
4. Run `npm run sync_prod` only if the release explicitly requires sync-managed tables.
5. Start the service with `npm start`.
6. Verify `GET /health/ready`.

Rollback note:

- If the application rollout fails after migrations were applied, investigate the migration set before redeploying an older backend build. The app is now migration-aware, so code rollback and schema rollback should be treated as separate operations.

