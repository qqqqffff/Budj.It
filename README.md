# Budj.It

Budgeting for Apollo SFS users: balances, bills, loans, cards and pay from every linked bank.
It runs at `https://budjit.apollo-sfs.com` as a sub-application of Apollo SFS, with its own
container, database and Keycloak client. Apollo's API is not involved and not modified.

| Folder | What |
|---|---|
| `web/` | The website: React, Vite, Tailwind, TanStack Router and Query |
| `server/` | The API: Express, Postgres, Plaid. In production it also serves the website |
| `deploy/` | Swarm stack, nginx site and deploy steps, run by apollo-sfs's `deploy.sh` |
| `Budj.It/` | The iOS app |

## Deploy

Check this repository out beside `apollo-sfs` on the manager node, then:

```bash
cd ../apollo-sfs
sudo ./deploy.sh subapp budjit deploy --test   # shows every step, changes nothing
sudo ./deploy.sh subapp budjit deploy
```

The first run generates the secrets, asks for the Plaid keys and writes `deploy/.env`
(to fill it in beforehand, start from [deploy/.env.example](deploy/.env.example)).
**Back that file up**: `BUDJIT_TOKEN_KEY` unlocks the stored bank tokens, and without it every
bank must be linked again. It then creates the `budjit` database, the `budjit` Keycloak client,
the image, the DNS record and the nginx site. Running it again is safe.

| Command | Use |
|---|---|
| `release` | Ship new code: back up, migrate, build, roll out |
| `status` | What is running and what is out of date |
| `backup` | Dump the database to `/var/backups/budjit` (also done before every migration) |
| `purge-user ID` | Erase a deleted Apollo user's data and unlink their banks |

`./deploy/deploy.sh COMMAND` in this repository is a shortcut for the same thing.

Before the first run:

- The Cloudflare origin certificate in `/etc/ssl/cloudflare` must cover `*.apollo-sfs.com`.
  The deploy checks this and stops if it does not.
- Port 8090 must stay closed to the internet, like Apollo's other container ports.

To restore a backup: `docker exec -i DB_APP_CONTAINER pg_restore --clean --if-exists -U USER -d budjit < FILE`.
Old dumps are not deleted automatically, and they are on the same machine: copy them elsewhere.

## Plaid

1. Create an account at [dashboard.plaid.com](https://dashboard.plaid.com) and copy the client ID
   and the secret for `sandbox` or `production` into the deploy prompts (or `deploy/.env`).
2. Under Developers > API, allow the redirect URI `https://budjit.apollo-sfs.com/plaid-oauth`.
3. For production, request access to Transactions, Liabilities and Investments. Recurring
   Transactions, Transactions Refresh and Balance are separate, billed add-ons. Budj.It works
   without them and says on each account what was not provided. Without Recurring Transactions
   there are no estimated bills or pay, only the due dates lenders report.

In sandbox, sign in to any test bank with `user_good` / `pass_good`. Remove sandbox banks before
changing `BUDJIT_PLAID_ENV` to `production`: their tokens do not work there.

Not every loan servicer shares its data with Plaid. **Banks > Check what an institution supports**
shows whether yours (MOHELA, AES, …) offers loan details before you link it.

## How data stays fresh

- Each connection refreshes once a day and everything is stored in Postgres. Pages read only from there.
- **Refresh** on an account fetches that account again, at most once every 5 minutes. The server
  stores and enforces the wait. Set `BUDJIT_PLAID_LIVE_REFRESH=false` to avoid Plaid's per-call
  charge; Refresh then returns Plaid's latest cached data.
- Balance changes come from daily snapshots. Before there is enough history they are worked out
  from transactions, or left blank.

## Access

People sign in on Apollo SFS's own login page: anyone opening Budj.It without a session is sent to
`https://apollo-sfs.com/login?return=…` and comes straight back, without a password prompt while
their Apollo session lasts ([auth_handoff.md](auth_handoff.md)). The deploy reads the shared
`HANDOFF_BUDJIT_SECRET` from Apollo's `.env`, so run Apollo's `./deploy.sh update` first if it is
missing. A Budj.It session lasts 12 hours; roles are read again at the next sign-in.

`BUDJIT_REQUIRED_ROLE` limits access to one realm role (`admin` by default); leave it empty to let
everyone in. Apollo does not hand off banned or suspended accounts to the website; the iOS app's
tokens come from Keycloak, which does not know about bans, so disable such users in Keycloak or
keep a required role. **Deleting** an Apollo account
leaves its data here until you run `purge-user`.

Signing out of Budj.It ends only Budj.It's session; Apollo's is separate.

## Develop

Needs Node 22, Postgres 16, and a Keycloak client like the one `deploy/apollo-subapp.sh` creates,
with `http://localhost:5173/api/v1/auth/callback` as redirect URI. With `APOLLO_LOGIN_URL`,
`APOLLO_HANDOFF_URL` and `HANDOFF_SECRET` unset, the website offers its own sign-in form instead of
Apollo's login page. UI work follows [app_design_guidelines.md](app_design_guidelines.md); see
[AGENTS.md](AGENTS.md).

```bash
cd server && npm ci && cp .env.example .env      # fill it in, then apply db/migrations/*.sql in order
npm run dev                                      # API on :8090
cd ../web && npm ci && npm run dev               # website on :5173, proxies /api
```

`TEST_DATABASE_URL=postgres://… npm test` in `server/` needs a disposable database and a superuser.
Plaid and Keycloak are faked there.
