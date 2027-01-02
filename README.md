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

Check this repository out beside `apollo-sfs` on the manager node, make a
[backup key](#backups) on your own computer, then:

```bash
cd ../apollo-sfs
sudo ./deploy.sh subapp budjit deploy --test   # shows every step, changes nothing
sudo ./deploy.sh subapp budjit deploy
```

The first run generates the secrets, asks for the Plaid keys and the backup key, and writes `deploy/.env`
(to fill it in beforehand, start from [deploy/.env.example](deploy/.env.example)).
**Back that file up**: `BUDJIT_TOKEN_KEY` unlocks the stored bank tokens, and without it every
bank must be linked again. It then creates the `budjit` database, the `budjit` Keycloak client, the
firewall rules for port 8090, the image, the DNS record and the nginx site. Running it again is safe.

| Command | Use |
|---|---|
| `release` | Ship new code: back up, migrate, build, roll out |
| `status` | What is running and what is out of date |
| `backup` | Dump the database, encrypted, to `/var/backups/budjit` (also done before every migration) |
| `purge-user ID` | Erase a user's data and unlink their banks |
| `revoke-sessions ID` | Sign a user out of Budj.It on every device |
| `rotate-key` | [Replace the key](#replacing-the-encryption-key) that encrypts the stored bank tokens |
| `open-port` | Remove the [firewall rules](#port-8090) for port 8090 |

`./deploy/deploy.sh COMMAND` in this repository is a shortcut for the same thing.

Before the first run:

- The Cloudflare origin certificate in `/etc/ssl/cloudflare` must cover `*.apollo-sfs.com`.
  The deploy checks this and stops if it does not.
- `age` encrypts the backups. The deploy offers to install it with apt.

`BUDJIT_MFA_REQUIRED='true'` in `deploy/.env` lets in only people who signed in with an authenticator
app or a passkey ([budjit_mfa_requirement.md](budjit_mfa_requirement.md)). Leave it out until the Apollo SFS version
that supports this is live: before that, nobody gets past the setup page.

**Do not go back to a version before 2.1** once this one has run. The old code cannot open bank tokens stored
since then, and does not know how data is fetched now. Restore a backup from before the upgrade instead.

## Operations

### Backups

Every deploy, `release` and `migrate` first writes an encrypted dump to `/var/backups/budjit`, and stops
if it cannot. Dumps are encrypted with [age](https://github.com/FiloSottile/age) to a public key, so the
server cannot read them. Make the key pair **on your own computer, never on the server**:

```bash
age-keygen -o budjit-backup-key.txt    # prints the public key, age1…
```

Keep that file in two safe places, such as a password manager and an offline copy: without it no backup
can be restored. Give the deploy only the public key (`BUDJIT_BACKUP_PUBLIC_KEY` in `deploy/.env`). To
change keys, replace it there, and keep the old file until the last dump made with it is gone.

After each new dump, dumps older than 30 days are deleted. Nothing deletes them in between, so run
`backup` monthly if you deploy less often. Dumps named `.dump`, without `.age`, come from older versions
and are **not encrypted**. The same rule removes them, or delete them yourself. The dumps are on the same
machine as the database: copy them elsewhere too.

### Restore a backup

A dump also brings back what people erased after it was made, so the steps below erase it again. They
assume a login on the server that may use Docker, and Apollo's `POSTGRES_APP_USER` being `apollo`.

1. On the server, stop the app (this takes a minute), save the record of events, and set the current database aside:

   ```bash
   umask 077
   sql() { docker exec -i "$(docker ps -qf name=apollo-sfs_db-app)" psql -X -v ON_ERROR_STOP=1 -U apollo "$@"; }
   docker service scale budjit_budjit=0
   sql -d budjit -c 'COPY security_events TO STDOUT' >~/budjit-events.tsv
   sql -d postgres -c 'ALTER DATABASE budjit RENAME TO budjit_before_restore' -c 'CREATE DATABASE budjit'
   sudo install -m 600 -o "$USER" /var/backups/budjit/budjit-DATE.dump.age ~/
   ```

2. On your computer, fetch the dump and send it back decrypted. It never touches the server's disk
   outside Postgres:

   ```bash
   scp SERVER:budjit-DATE.dump.age .
   age -d -i budjit-backup-key.txt budjit-DATE.dump.age | ssh SERVER \
     'docker exec -i $(docker ps -qf name=apollo-sfs_db-app) pg_restore --single-transaction -U apollo -d budjit'
   ```

3. On the server, in the same shell, erase again what was erased since, then start the app:

   ```bash
   sql -d budjit -c 'CREATE TABLE kept_events (LIKE security_events)' -c 'COPY kept_events FROM STDIN' <~/budjit-events.tsv
   sql -d budjit <~/Budj.It/deploy/after-restore.sql
   (cd ~/apollo-sfs && sudo ./deploy.sh subapp budjit release)
   ```

4. Check the site. Then delete what you set aside, because it holds bank data:

   ```bash
   sql -d postgres -c 'DROP DATABASE budjit_before_restore'
   rm ~/budjit-events.tsv ~/budjit-DATE.dump.age
   ```

To go back instead, scale to 0, drop `budjit`, rename `budjit_before_restore` to `budjit`, and `release`.
On a new server, copy `deploy/.env` there and run `deploy` first; it creates the empty database and its login.

If the old database cannot be read, skip the `COPY` in step 1 and the first two commands of step 3. The
app's log has the same events, for as far back as it goes: before anyone uses the site, run `purge-user`
for every user in
`docker service logs budjit_budjit 2>&1 | grep -E '"(data_erased|account_deleted|inactive_erased)"'`.

### Encrypted disks

`status` shows whether the database's folder and `/var/backups/budjit` are on a LUKS volume, and `deploy`
warns when they are not and Plaid is in production. To look yourself:

```bash
findmnt -no SOURCE --target /home/apollo/apollo-sfs/docker/postgresql-app   # prints a device
lsblk -s -o NAME,TYPE,MOUNTPOINTS DEVICE                                     # look for "crypt"
```

"NOT encrypted" means no LUKS layer was found. A self-encrypting drive or a cloud volume may be encrypted
all the same: check its own settings. If nothing encrypts it, whoever takes the disk can read all bank data:
keep `BUDJIT_PLAID_ENV` on `sandbox` until that is fixed.
[disk_encryption.md](disk_encryption.md) encrypts the whole system disk in place, over SSH. The whole disk, because
`deploy/.env`, Docker's secrets (`/var/lib/docker/swarm`) and swap need it as much as the database does. From then on
someone has to type a passphrase over SSH after every restart.

### Port 8090

Docker publishes the port on every address of the machine and bypasses `ufw`, so the deploy installs
`budjit-firewall.service`, which drops traffic to 8090 that does not come from this machine, for IPv4 and
IPv6. It runs again whenever Docker starts. `status` shows whether the rules are in place. After the first
deploy, check from **another machine on the same network**:

```bash
curl -m 5 http://SERVER_LAN_ADDRESS:8090/api/v1/health       # must time out
curl -m 5 -g 'http://[SERVER_IPV6]:8090/api/v1/health'       # must time out, if the server has IPv6
```

and on the server, also after a reboot:

```bash
curl http://127.0.0.1:8090/api/v1/health                     # must answer {"status":"ok"}
systemctl is-active budjit-firewall
```

### Secrets

The app reads its secrets from files in `/run/secrets`, which are Docker Swarm secrets named after a hash
of their value. To change one, edit `deploy/.env` (or Apollo's, for the handoff secret) and run `deploy`.
The exception is `BUDJIT_TOKEN_KEY`: never edit it, see [below](#replacing-the-encryption-key).
The previous version's secrets are kept so that `docker service rollback budjit_budjit` works; older ones are
removed. Versions before 2.1 passed them as environment variables. Those values stay in Docker's records of
old tasks for about five releases, so change any that someone with access to Docker should not have seen.

Anyone who can use Docker on the server can still read every secret. Keep that group small.

### Replacing the encryption key

`BUDJIT_TOKEN_KEY` encrypts the stored bank tokens. Never edit it by hand. In the apollo-sfs repository:

```bash
sudo ./deploy.sh subapp budjit rotate-key            # repeat until it succeeds
sudo ./deploy.sh subapp budjit rotate-key --finish   # then remove the old key
```

The first command backs up the database, writes a new key next to the old one in `deploy/.env`, restarts
Budj.It on the version it already runs, and encrypts every token again. Users stay signed in and no bank has to
be linked again. If it stops for any reason, run it again: it continues with the same key. Other changes waiting
in `deploy/.env` go live with it. Copy `deploy/.env` to your own backup after each command. Until `--finish`,
`status` says that the key is being replaced.

**If the key and the database (or a backup) both leaked,** a new key is not enough, because the tokens
themselves are known. Have Plaid replace them too, giving the current time in UTC:

```bash
sudo ./deploy.sh subapp budjit rotate-key --new-tokens 2026-01-31T18:00Z
```

Repeat it with the same time until it succeeds, and only then use `--finish`, which does not check this part.
Backups made before the replacement can no longer reach any bank.

**Older backups need the old key.** Before `--finish`, save a copy of `deploy/.env` off the server and keep it as
long as those backups. After restoring one, put its key in `BUDJIT_TOKEN_OLD_KEYS` and run `rotate-key`.

`BANK TOKENS CANNOT BE OPENED` in the app's log means that a stored token needs a key that is in neither setting.
Put that key in `BUDJIT_TOKEN_OLD_KEYS` and run `rotate-key`.

`--finish` lists copies of `deploy/.env` under `/var/backups/apollo-sfs` that may still hold the old key.
Delete them if it leaked.

### Logs

nginx logs Budj.It's requests without query strings or referrers, because sign-in passes a one-time code
there. Logs from before 2.1 do contain such codes (long expired). Delete them once:

```bash
sudo sh -c 'rm -f /var/log/nginx/budjit.access.log*' && sudo nginx -s reopen
```

### Connections inside the server

Budj.It talks to Postgres, Keycloak and Apollo's API without TLS, over Apollo's Docker network, which is not
encrypted. All of them are pinned to the manager node, so this traffic never leaves the machine, but any other
container on that network could listen in. **None of these services may move to another machine before these
connections use TLS or the network is created with `--opt encrypted`.** Both are changes to Apollo SFS.

### Updates

GitHub checks every pull request, `main` and, once a week, all packages (`.github/workflows/checks.yml`).
Dependabot proposes updates. A vulnerability that affects Budj.It is fixed and deployed within **7 days if
critical, 30 days if high**, counted from the day it is published.

## Plaid

1. Create an account at [dashboard.plaid.com](https://dashboard.plaid.com) and copy the client ID
   and the secret for `sandbox` or `production` into the deploy prompts (or `deploy/.env`).
2. Under Developers > API, allow the redirect URI `https://budjit.apollo-sfs.com/plaid-oauth`.
3. For production, request access to Transactions, Liabilities and Investments. Recurring
   Transactions, Transactions Refresh and Balance are separate, billed add-ons. Budj.It works
   without them and says on each account what was not provided. Without Recurring Transactions
   there are no estimated bills or pay, only the due dates lenders report.

The iOS app uses the same redirect URI. So that iOS opens it in the app, nginx serves
`/.well-known/apple-app-site-association` from `deploy/nginx.conf`, and the app needs the matching
Associated Domains entitlement ([apple_app_site_association.md](apple_app_site_association.md)).

In sandbox, sign in to any test bank with `user_good` / `pass_good`.

### Sandbox and production

Banks, budgets and goals belong to the environment they were made in, and the database shows a request only one of the
two (`009_environments.sql`). Everything from before that migration counts as sandbox data. After changing
`BUDJIT_PLAID_ENV`, everyone starts empty and the other environment's data stays where it is.

**Admins can switch** their own session on the profile page, in the app and on the website. It lasts until they sign in
again (in the app, until they sign out). Set both `BUDJIT_PLAID_SECRET` (production) and `BUDJIT_PLAID_SANDBOX_SECRET`.
From sandbox the switch to production is left out while the database's disk is not encrypted, because the terms promise
no real bank data until then. Exports contain both environments, and deleting one's data deletes both.

**Without premium:** in the sandbox every Apollo account may use Budj.It. The app asks for a (test) subscription at sign-in, and
that can be skipped. In production it can't, except by testing accounts during their 7 days. Admins are never asked. This
needs `BUDJIT_REQUIRED_ROLE='premium'`; with `admin`, nobody else gets in anywhere.

An image from before the migration finds no data at all, so go back only together with a backup.

**Going from testing to production:**

1. In Apollo's `.env` set `SIGNUP_SANDBOX_ENABLED=false` and redeploy its api. This starts the 7 days for testing accounts
   and emails them. 90 days later, accounts that were opened for testing and never subscribed are deleted.
2. Set `BUDJIT_PLAID_ENV='production'` and deploy. The deploy refuses while the setting above is still on.

Not every loan servicer shares its data with Plaid. **Banks > Check what an institution supports**
shows whether yours (MOHELA, AES, …) offers loan details before you link it.

## How data stays fresh

Everything is stored in Postgres, and pages read only from there. Banks are asked for data only when:

| When | What is fetched |
|---|---|
| Someone signs in or opens Budj.It | Balances and the past 14 days of transactions (more after a longer absence), once every 24 hours per bank |
| A bank is linked or reconnected | Balances and the past 90 days |
| Someone presses **Refresh** on a bank or an account | The same as a visit, at most once every 5 minutes |
| Someone presses **Load older** on an account | 90 more days, back to one year at most |

- **Every client must call `POST /api/v1/visits` when it is opened.** Without it nothing is fetched, and after
  a year the user counts as gone and is erased.
- Requests a client makes by itself, such as polling, must send `X-Background: 1`. They then do not keep an
  idle session alive.
- `BUDJIT_PLAID_LIVE_REFRESH='false'` avoids Plaid's per-call charge. Refresh then returns Plaid's latest
  cached data.
- Balance changes come from saved daily balances. Before there is enough history they are worked out
  from transactions, or left blank.

Bank records older than one year are deleted daily. A connection whose permission was withdrawn at the bank
is deleted after 30 days, and everything about a user after a year without a visit.

## Access

People sign in on Apollo SFS's own login page: anyone opening Budj.It without a session is sent to
`https://apollo-sfs.com/login?return=…` and comes straight back, without a password prompt while
their Apollo session lasts ([auth_handoff.md](auth_handoff.md)). The deploy reads the shared
`HANDOFF_BUDJIT_SECRET` from Apollo's `.env`, so run Apollo's `./deploy.sh update` first if it is
missing.

A Budj.It session ends after 15 minutes without activity and after 60 minutes in any case, because it shows
bank data and roles are read only at sign-in. Apollo then signs the person in again without a prompt. Signing
out of Budj.It leaves the Apollo session alone; the profile page can end all Budj.It sessions at once.

**The iOS app** has its own sign-in form for Apollo SFS accounts, and a sign-up form for new ones.
Both offer Apple and Google, and a passkey instead of a password. The sign-in form asks for the email first. Signing in with them only opens accounts that exist; signing up with them still asks for a
username and the payment, and needs the patch below. Face ID or Touch ID is
required. Signing up costs a premium subscription ($1 a month or $10 a year, through PayPal), and the account is created only
when PayPal confirms it. The Budj.It terms are agreed to before paying, and recorded when the new account first signs in. Before releasing the app:

1. Apply [patches/apollo-sfs-paid-signup.patch](patches/apollo-sfs-paid-signup.patch) in the Apollo SFS repository
   (`git apply`), and follow "Releasing" in its `docs/paid_signup.md`. It also publishes the file that lets iOS use
   Face ID for `apollo-sfs.com`.
2. Apply [patches/apollo-sfs-passkey-login.patch](patches/apollo-sfs-passkey-login.patch) on top of it. Release with
   `./deploy.sh release --migrate` (migration 072), restart Keycloak with the new `KC_FEATURES`, and grant the `impersonation`
   role as in its `keycloak/KC_setup.md` §1. Apollo must be able to send email: people who signed in with a password, and
   accounts without one, confirm Face ID with an emailed code.
   Then apply [patches/apollo-sfs-testing-checkout.patch](patches/apollo-sfs-testing-checkout.patch), with migration 073. It adds
   paying by card and Apple Pay in the app, test payments, testing accounts and resetting a password with a code. It also
   passes the PayPal plan IDs to Apollo's api, without which PayPal's button answers that sign-up is unavailable.
   For Apple Pay, allow the merchant ID `merchant.com.apollosfs` for the app's identifier in Apple's developer portal. For test
   payments set the `PAYPAL_SANDBOX_*` settings and `SIGNUP_SANDBOX_ENABLED=true` in Apollo's `.env`.
3. Deploy Budj.It, then set `BUDJIT_REQUIRED_ROLE='premium'` and `BUDJIT_MFA_REQUIRED='true'` and deploy again. With the default
   role, `admin`, people who pay would still be refused.

`BUDJIT_REQUIRED_ROLE` limits access to one realm role (`admin` by default); leave it empty to let
everyone in.

**Bans.** Apollo does not hand off banned or suspended accounts, so a ban reaches the website within 60 minutes.
To end access now, ban the person in Apollo first, then run `revoke-sessions ID`. The iOS app's tokens come from
Keycloak, which does not know about bans and which `revoke-sessions` does not reach: disable such users in
Keycloak too.

**Deleted accounts.** Budj.It asks Keycloak every minute whether its users still exist. When an account is gone, it
ends access at Plaid and erases the data, usually within two minutes. Run `purge-user ID` yourself:

- for accounts deleted before this version was first deployed, or before Keycloak was rebuilt. The log says
  `is not in Keycloak, but this Keycloak never knew them`.
- when the log says `ACCOUNT DELETION CHECK STOPPED`. Too many accounts disappeared at once, so nobody was erased.
  Find out why first: a broken Keycloak looks the same.

## Terms and security

Nobody can link, reconnect or widen a bank connection before accepting the terms in
[server/src/terms.ts](server/src/terms.ts). The server enforces it and stores who accepted which
version, and when. Anyone can read them at `/terms`. Changing the wording needs a new `version`,
and then everyone is asked again.

Known security gaps and the plan for closing them are in [security_review.md](security_review.md).

## Develop

Needs Node 22, Postgres 16, and a Keycloak of your own with a [development client](#development-client). With `APOLLO_LOGIN_URL`,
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

### Development client

The production client cannot sign anyone in: password and redirect sign-in are off, because the website uses
Apollo SFS's login page. For development, create another client in **your own Keycloak, never in production**:

```bash
kcadm.sh config credentials --server http://127.0.0.1:8180 --realm master --user admin
kcadm.sh create clients -r apollo-sfs-realm -f - <<'JSON'
{ "clientId": "budjit-dev", "publicClient": false, "secret": "development-only",
  "directAccessGrantsEnabled": true, "standardFlowEnabled": true,
  "redirectUris": ["http://localhost:5173/api/v1/auth/callback"],
  "attributes": { "pkce.code.challenge.method": "S256" },
  "protocolMappers": [{ "name": "audience", "protocol": "openid-connect", "protocolMapper": "oidc-audience-mapper",
    "config": { "included.client.audience": "budjit-dev", "access.token.claim": "true", "id.token.claim": "false" } }] }
JSON
```

Then set `KEYCLOAK_CLIENT_ID=budjit-dev` and `KEYCLOAK_CLIENT_SECRET=development-only` in `server/.env`.
