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
- `GAME_API_KEY` — shared key that game servers send in the `X-Game-Api-Key` header when calling `/api/*`; must differ from `API_SECRET`
- `TELEGRAM_BOT_TOKEN`
- `TON_MNEMONIC`

Optional runtime flags:

- `DB_AUTO_SYNC=true` enables Sequelize sync during startup
- `DB_SYNC_FORCE=true` recreates the schema during sync
- `DB_RUN_MIGRATIONS=true` applies pending migrations during startup
- `DB_RUN_SEEDS=true` runs seeders during startup
- `SESSION_COOKIE_SECURE=true` forces secure cookies behind HTTPS-only deployments
- `SEED_ADMIN_EMAIL` and `SEED_ADMIN_PASSWORD` seed a password-based admin account during bootstrap
- `EMAIL_SIGN_UP` opens sign-up by email and password (`false` by default in production, where players come through Telegram; existing accounts such as the admin's still sign in by password)
- `AUTH_IP_LIMIT_PER_MINUTE` (default 20) limits sign-in, sign-up and Telegram sign-in requests per address; `AUTH_FAILED_SIGN_IN_LIMIT` (default 5) wrong passwords for one email pause its password sign-in for `AUTH_FAILED_SIGN_IN_WINDOW_MINUTES` (default 15), from any address. Counters live in process memory: fine for one backend process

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

## Gift withdrawals (collectible gift stock)

Players can withdraw collectible Telegram gifts that the platform holds on a
Telegram Business account. The bot reads that account's gifts and transfers
them on approval.

Setup:

1. Use a separate Telegram account with Premium (Telegram Business is part of it).
2. Enable Business Mode for the bot in @BotFather.
3. On the account: Settings → Telegram Business → Chatbots → add the bot and
   grant the gift and Stars rights (view, transfer and upgrade gifts, transfer Stars).
   The bot receives the connection automatically (`business_connection` update);
   `TELEGRAM_BUSINESS_CONNECTION_ID` can pin one explicitly.
4. Put collectible gifts and some Stars on the account (a transfer usually costs Stars).
5. `POST /admin/gifts/sync` pulls the gifts into the `stock_gifts` table.
6. Prices come from the GiftAsset aggregator (Portals, Tonnel, MRKT, GetGems)
   when `GIFTASSET_API_KEY` is set (key from @giftasset_api_tokens_bot): the
   lowest current listing for the gift's model, else for its collection, in TON,
   converted at the current TON rate plus `GIFT_PRICE_MARKUP_PERCENT` (default
   10). Prices refresh every 10 minutes and are not used once older than an
   hour. `POST /admin/gifts/prices/refresh` refreshes them now.
7. `POST /admin/gifts/price` with `{ "id": <stock gift id>, "price": <balance units> }`
   sets a manual price that overrides the market; `"price": null` returns the
   gift to market pricing. `GET /admin/gifts` lists the stock with both prices.

A gift is offered only when it is priced, transferable and past Telegram's
transfer cooldown. A withdrawal request reserves it; approval calls
`transferGift`; rejection refunds the player and releases the gift. Telegram
requires the recipient's chat to have been active within the last 24 hours,
otherwise the transfer is refused and the request stays pending.

## Gift market (deposits and withdrawals by gift)

Players deposit collectible Telegram gifts and withdraw them, priced by
Telegram's own gift market. A Telegram **user** account (bots cannot use the
market) receives deposited gifts and buys gifts for withdrawals. Use a
separate account for it, not a personal one: the server holds its session.

Setup:

1. Create an app at https://my.telegram.org → API development tools; set
   `TELEGRAM_API_ID`, `TELEGRAM_API_HASH` and `GIFT_MARKET_SESSION` (a file
   path, e.g. `secrets/gift-market.session`) in `.env`.
2. Give the account a username (players send gifts to it) and a cloud password.
3. Run `npm run gift_market_login` in a terminal on the server and sign in.
   The session file gives full access to the account: keep it readable by the
   backend only, out of git and images (mount it as a volume in Docker).
4. Keep Stars on the account (cheapest bought on Fragment for TON).
5. `GET /admin/gift-market/catalog` lists collections on resale;
   `POST /admin/gift-market/collections` with `{ gift_id, enabled, max_stars }`
   opens one: an open collection is both accepted on deposit and given out on
   withdrawal, so deposited gifts serve withdrawals. Start with collections
   that have thousands of listings.

Prices, refreshed every 10 minutes, two per collection: the cheapest listing
of all (in Stars; often a seller who takes TON only) and the cheapest listing
that can be paid in Stars, which is usually noticeably higher. A deposit is
credited with the first at `GIFT_MARKET_STARS_SELL_USD` per Star minus
`GIFT_MARKET_DEPOSIT_DISCOUNT_PERCENT`; a withdrawal costs the second at
`GIFT_MARKET_STARS_BUY_USD` plus `GIFT_MARKET_WITHDRAW_MARKUP_PERCENT` (that is
what the account can buy), so a gift in and out again is never a profit.

A deposited gift is priced by its model: the cheapest listing of the same
model (a rare model can cost many times the collection's cheapest). With fewer
than `GIFT_MARKET_MODEL_MIN_LISTINGS` (default 5) listings of the model the
price is easy to push up, so such a gift is held for a moderator. The deposit
screen lists the collectibles on the player's Telegram profile (Bot API
`getUserGifts`: only gifts shown on the profile) with what each would bring.

Deposits are credited as soon as the gift arrives (reason `deposit_gift`),
once per gift. A deposit by gift has to be bet `GIFT_MARKET_DEPOSIT_WAGER`
times (default 1) before that amount can be withdrawn
(`users.wager_remaining`, migration 016: deposits by gift raise it, bets lower
it). Otherwise the platform would be an exchange turning gifts into cash
above the market: Telegram's market keeps 20% of a sale for Stars and 10% for
TON. A gift from someone without an account, of a collection not
accepted, without a price or above `max_stars` is held:
`POST /admin/gift-market/gifts/credit` with `{ id }` credits it to its sender.
Only gifts received after the market was first started count.

All collections on the market are open by default
(`GIFT_MARKET_ALL_COLLECTIONS`, new ones are added every 30 minutes; an admin
can switch single ones off). A background pass reads their prices one
collection at a time with a pause (`GIFT_MARKET_SWEEP_PAUSE_MS`), and every
request to the market account goes out one by one, a FLOOD_WAIT waited out:
Telegram slows down or limits an account that floods it. A deposit worth more
than `GIFT_MARKET_AUTO_CREDIT_MAX` (default 100) waits for a moderator.

A withdrawal takes two steps: the open collections with their price "from"
(`GET /transactions/withdraw/options`, `methods.gift.market_collections`),
then the models of the chosen one (`GET /transactions/withdraw/market-gifts
?collection=market-<id>`): up to 12 models from its cheapest listings payable
in Stars, with prices read now (cached 10 minutes). Pictures come through the
bot when the screen asks for them. The player picks a model. Withdrawals wait for a moderator. On approval the player gets a
deposited gift of that model if one can be passed on, otherwise the cheapest
listing of the model is bought straight onto the player's account, if the market has not risen more
than `GIFT_MARKET_PRICE_TOLERANCE_PERCENT` since the request. The player must
have written to the account first (Telegram does not let it reach strangers).
A purchase or transfer that got no answer leaves the request "processing" for
an admin to check, as with other payouts.

`tools/gift-market-probe` (repository root) is a local script for trying the
market with your own account.

## Traffic sources

A link to the mini app can carry a source tag in `startapp`; the tag is saved
on the account it creates (`users.source`, migration `012_user-source`) and is
never changed afterwards.

- `?startapp=tgads-nov`: a source tag (letters, digits, `-`, `_`; stored in lower case)
- `?startapp=x12_tgads-nov` or `?startapp=345_tgads-nov`: a referral link or a player's invite, plus a tag
- `?startapp=_2026`: a tag of digits only needs the leading `_` (otherwise it is read as an invite)

`GET /admin/traffic-stats?days=30` reports, per tag, the accounts created in
the period: sign-ups, players, depositors, deposits, completed withdrawals,
bets and what the games kept. Accounts without a tag are grouped as
`(referral)` or `(none)`. The admin page shows the report and builds the links.

Only Telegram sign-ups carry a tag; a link that opens the bot chat
(`?start=`) instead of the mini app does not pass it.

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

