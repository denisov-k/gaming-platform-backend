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

- `npm run sync_dev` creates or updates tables for the development environment.
- `npm run seed_dev` inserts initial roles, tasks, users and game links if the database is empty.
- `npm run reset_dev` force-recreates the schema and then seeds it.

Runtime startup now only authenticates to PostgreSQL unless `DB_AUTO_SYNC=true` is set explicitly.

