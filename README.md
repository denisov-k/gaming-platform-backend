# Gaming Platform Backend

## Getting Started

First, run the development server:

```bash
npm run dev
# or
yarn dev
# or
pnpm dev
# or
bun dev
```

Open [http://localhost:3000](http://localhost:3000) with your browser to see the result.

## Database lifecycle

The backend no longer mutates the database schema automatically on startup by default.

- `npm run migrate_dev` applies pending schema migrations for the development environment.
- `npm run sync_dev` creates or updates tables for the development environment.
- `npm run migrate_money_dev` converts existing money-related columns from float/integer storage to decimal storage without resetting the database.
- `npm run seed_dev` inserts initial roles, tasks, users and game links if the database is empty.
- `npm run reset_dev` force-recreates the schema and then seeds it.

Runtime startup now only authenticates to PostgreSQL unless `DB_AUTO_SYNC=true` or `DB_RUN_MIGRATIONS=true` is set explicitly.

Recommended order for an existing development database:

```bash
npm run migrate_dev
npm run sync_dev
```

## Tests

Integration tests run against a dedicated PostgreSQL database and refuse to reset any database whose name does not contain `test`.

```bash
npm test
```

By default the script uses `DB_NAME=platform_test`. If your local credentials differ from `.env`, override `DB_HOST`, `DB_PORT`, `DB_USER` and `DB_PASSWORD` before running the suite.

