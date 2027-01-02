# Security review and work plan

Reviewed 2026-12-23 on branch `prerelease-2.1.0`: `server/`, `web/`, `deploy/`, `Dockerfile`, the iOS
sources, git history, and (read-only) the parts of Apollo SFS that Budj.It relies on. Each task below
can be handed to one agent. Severity assumes real banks and ordinary users, not today's default of
admin-only access with Plaid's sandbox.

**No way for one user to read another's data was found, and no critical issue.** The gaps are in what
surrounds the data: backups, retention, audit records, session revocation, MFA and secrets.

**Not covered:** the live server, Keycloak's live settings, Cloudflare and the Plaid dashboard were not
inspected, and this was not a penetration test. Tasks marked *check on host* need that access.

## How to work on this file

1. Read [AGENTS.md](AGENTS.md) first. Never change Apollo SFS's API. Anything in the Apollo SFS
   repository needs the user's approval.
2. Follow the waves below. A lane is one agent's share of the code, so a task can need two lanes.
   Lanes in the same wave can run in parallel, each in its own git worktree.
3. Set your tasks to `in progress` in the table, and to `done` only when every "Done when" line holds.
   If you stop early, write what is left under the task. Do not mark partial work done.
4. Confirm the finding still holds before fixing it. If it does not, set `not needed` and say why.
5. Do not take a `needs decision` task until the user has answered the question in [Decisions](#decisions).
6. Migrations are re-applied on every deploy, so they must be idempotent. Use the number given in the task.
7. The terms people accept ([server/src/terms.ts](server/src/terms.ts)) describe how the app behaves today.
   Tasks marked **Terms** make a sentence there untrue: update it, set a new version, and update
   [server/test/terms.test.ts](server/test/terms.test.ts). Everyone is then asked to accept again, so
   release these tasks together where possible.
8. Run the checks in AGENTS.md. Database tests are skipped, not failed, without `TEST_DATABASE_URL`;
   a run with skipped suites does not count.

## Status

"Done" means built and tested against stand-ins for Plaid, Keycloak and Apollo SFS. Nothing has been deployed. The task
texts below describe the code as it was before the work (commit `4c027c8`).

| ID | Severity | Task | Lane | Status |
|---|---|---|---|---|
| [SEC-01](#sec-01) | High | Encrypt backups and delete old ones | C | done; needs your backup key at the next deploy |
| [SEC-02](#sec-02) | High | Stop collecting for people who have left | B | done; try the account check on the real Keycloak |
| [SEC-03](#sec-03) | High | Record security events | A, B | done |
| [SEC-04](#sec-04) | High | End sessions on inactivity, ban and request | A, D | done |
| [SEC-05](#sec-05) | High | Multi-factor sign-in | A, D | both sides built, with authenticator apps and passkeys; **switch it on** after releasing both (`BUDJIT_MFA_REQUIRED`) |
| [SEC-06](#sec-06) | High | Encrypt financial data at rest | C | **open**: the disk is not encrypted (D2). Do the steps in [disk_encryption.md](disk_encryption.md) |
| [SEC-07](#sec-07) | Medium | Keep sign-in codes out of nginx logs | C | done; delete the old logs on the host once |
| [SEC-08](#sec-08) | Medium | Move secrets out of environment variables | A, C | done; consider changing the old values (README, "Secrets") |
| [SEC-09](#sec-09) | Medium | Make the encryption key replaceable | E | done: `rotate-key`; `--new-tokens` is untested against Plaid |
| [SEC-10](#sec-10) | Medium | Close port 8090 to everything but nginx | C | done; check from another machine after deploying |
| [SEC-11](#sec-11) | Medium | Turn off unused sign-in methods in production | A, C | done |
| [SEC-12](#sec-12) | Medium | Act on permission withdrawn at the bank or Plaid | B, D | done |
| [SEC-13](#sec-13) | Medium | Let people export and erase their data themselves | B, D | done |
| [SEC-14](#sec-14) | Medium | Collect less transaction history | B, D | done |
| [SEC-15](#sec-15) | Medium | Automated checks and pinned builds | C | done; has not run on GitHub yet |
| [SEC-16](#sec-16) | Medium | Written security program and incident plan | lead | written ([security_program.md](security_program.md)), one person responsible; no stand-in or lawyer yet |
| [SEC-17](#sec-17) | Low | Tie a saved Plaid Link run to its user | D | done |
| [SEC-18](#sec-18) | Low | Clear the browser on sign-out; add Permissions-Policy | A | done; open Plaid Link once in a browser |
| [SEC-19](#sec-19) | Low | Check the token issuer | A | done; compare one real token before deploying |
| [SEC-20](#sec-20) | Low | Forward only Budj.It's own cookies | C | done |
| [SEC-21](#sec-21) | Low | Limit expensive requests per user | B | done |
| [SEC-22](#sec-22) | Low | Keep database values out of error logs | A | done |
| [SEC-23](#sec-23) | Low | Respect expiry of Plaid's webhook keys | B | done |
| [SEC-24](#sec-24) | Low | Encrypt internal connections | C | done as documentation (README, "Connections inside the server") |
| [SEC-25](#sec-25) | Info | Requirements before the iOS app handles real data | – | built; see what is left in the task |

| Wave | Lanes (run in parallel) | Waits for |
|---|---|---|
| 1 | A: sign-in and sessions · B: bank data · C: deployment and builds | the event helper (`server/src/events.ts`, done) |
| 2 | D: website · E: key rotation | wave 1 |

### Before and after the first deploy

These could not be tested here:

1. Before: compare a real token's `iss` with `<KEYCLOAK_PUBLIC_URL>/realms/<realm>` (SEC-19).
2. After: sign in through Apollo SFS, then link and refresh a sandbox bank. Do it once on a phone, with a bank that opens
   its own app (SEC-17, SEC-18).
3. After: delete a test account in Apollo SFS and check that its data is gone within a few minutes (SEC-02).
4. Before real banks: encrypt the server's disk (SEC-06), until `status` reports both disks as encrypted, and switch
   multi-factor sign-in on (SEC-05). Then update "What is still open" in [server/src/terms.ts](server/src/terms.ts), which
   tells users that neither is done and that only test banks are used.
5. After: check port 8090 from another machine (SEC-10).
6. After: restore one backup, to learn that the key works (SEC-01).

Known limits:

- Restoring a backup brings back single accounts whose permission was withdrawn at the bank after the backup was made,
  because the record of events names the connection, not the account.
- With multi-factor sign-in required, someone who has not set it up cannot export or erase their data on the website. They can
  write to the privacy address.

## Decisions

Answered by the user on 2026-12-23. These override anything older in this file.

| | Question | Decision |
|---|---|---|
| D1 | Multi-factor sign-in? | Yes. Apollo SFS provides it, with an authenticator app. Emailed codes do not count (decided later the same day). Passkeys count too (decided 2026-12-28). Budj.It has the check ready behind a setting and sends people without it to the multi-factor section of its own profile page. The contract is in [budjit_mfa_requirement.md](budjit_mfa_requirement.md). |
| D2 | Is the server's disk encrypted? | **No.** Checked on the server on 2026-12-23: the database's disk and `/var/backups` are the same plain ext4 partition, with no LUKS layer. Because D5 assumes the Safeguards Rule, it has to be encrypted before real bank data is stored. It will be encrypted in place, over SSH (2026-12-28). The server uses Plaid's sandbox, with test banks only. |
| D3 | When to stop fetching, and when to erase? | Fetch only when someone signs in or opens Budj.It, at most once every 24 hours, plus a refresh they ask for per institution. Erase records after one year. Erase everything at once when the Apollo SFS account is deleted, or when the user asks on the profile page. |
| D4 | How much transaction history? | 90 days at first, older on request per account, and the past 14 days on each daily fetch. |
| D5 | Does the FTC Safeguards Rule apply? | Work as if it does. |
| D6 | Who sees this file and the security program? | Users accept both before linking a bank (2026-12-28). They get a version written for them, in [server/src/terms.ts](server/src/terms.ts), because the files themselves name weak spots and the response to a break-in. |

## High

### SEC-01
**Encrypt backups and delete old ones.** Confirmed in code. **Terms** (section 7, last paragraph).

- **Problem:** [deploy/apollo-subapp.sh](deploy/apollo-subapp.sh) writes a plain `pg_dump` of
  every balance and transaction to `/var/backups/budjit` before each migration. The files are readable
  by root only, but they are not encrypted, are never deleted, and sit on the same disk as the database.
  Data a user erased stays in them indefinitely, and restoring one brings it back.
- **Fix:** Pipe the dump straight into public-key encryption (`age`, for example), so no plain file is
  written and the server cannot open its own backups. Keep the private key off the server. Delete dumps
  older than 30 days after a new one succeeds, always keeping the newest. After a restore, repeat any
  erasures made since the dump, using the events from SEC-03.
- **Files:** `deploy/apollo-subapp.sh`, `deploy/.env.example`, `README.md` (restore steps).
- **Done when:** no plain dump touches the disk; a missing key stops the backup and the migration; an
  encrypted dump has been restored into an empty database; old dumps are removed; `--test` still changes nothing.
- **Standards:** 16 CFR 314.4(c)(3) and (c)(6); ASVS 14.2.4, 14.2.7.

### SEC-02
**Stop collecting for people who have left.** Confirmed in code. Decided in D3. **Terms** (sections 2, 3 and 7).

- **Problem:** Every connection is refreshed daily, whether or not its owner still visits, and deleting an Apollo SFS
  account does not reach Budj.It, so a former user's transactions keep arriving until someone runs `purge-user`.
- **Fix, fetching:** No scheduled fetches. A visit (sign-in or opening the app) queues each connection last fetched more
  than 24 hours ago. The only other fetches are the first load after linking, reconnecting, a refresh the user asks for,
  and older transactions they ask for.
- **Fix, deleted accounts:** Apollo SFS sends no notice, and its API must not change for Budj.It. Budj.It therefore asks
  Keycloak every minute whether each of its users still exists, and erases those who do not. Erasing cannot be undone,
  so it takes two "not found" answers in a row, a working lookup of Budj.It's own service account in the same
  pass, and a stop when many users vanish at once. Only a Keycloak that once found a user can report them gone, so a
  rebuilt one erases nobody; `purge-user` covers accounts deleted before this check was first switched on.
- **Fix, retention:** A daily job deletes bank records older than one year, and erases everyone who has not visited for a year.
- **Done when:** tests show no fetch without a visit, one per 24 hours with visits, erasure of a deleted account at Plaid and in
  every table, no erasure when Keycloak is down or wrong, and the one-year limits.
- **Standards:** 16 CFR 314.4(c)(6); ASVS 7.4.2, 14.2.7.

### SEC-03
**Record security events.** Confirmed in code.

- **Problem:** Successful sign-ins, refused access, linking or removing a bank, exports and erasures leave
  no record. After an incident there would be no way to tell what happened or who was affected.
- **Fix:** Add an append-only `security_events` table and a small helper. Record: signed in, sign-in
  refused, signed out, access refused, terms accepted, bank linked / repaired / removed, data exported,
  data erased, sessions revoked. Store time, user ID, event, connection ID where relevant, and IP address.
  Never store names, amounts, institutions, tokens or codes. The API role may insert but not read, change
  or delete; erasing a user keeps their events (they hold no financial data). Delete events after one year.
  Also write each event as one JSON line to stdout, so it can be sent to another machine later.
- **Files:** `server/db/migrations/005_security_events.sql`, new `server/src/events.ts`, `server/src/app.ts`,
  `server/src/auth.ts`, `server/src/routes/{auth,connections,me,terms}.ts`, tests.
- **Done when:** a test covers each event; the API role gets a permission error on `SELECT`, `UPDATE` and
  `DELETE`; a test fails if a token, code or institution name reaches the log; terms and README mention the
  record and its one-year life (**Terms**, sections 3 and 7).
- **Standards:** 16 CFR 314.4(c)(8); Plaid Developer Policy, Security ("log and review"); ASVS 16.3.1 to 16.3.3.

### SEC-04
**End sessions on inactivity, ban and request.** Confirmed in code.

- **Problem:** A session lasts 12 hours ([config.ts](server/src/config.ts)) with no inactivity
  limit, and its roles are fixed at sign-in. Someone banned by Apollo SFS, or who loses the required role,
  keeps access for up to 12 hours. A shared computer stays signed in as long. Neither the user nor the
  operator can end other sessions, short of erasing the user's data.
- **Fix:** Require a new handoff every 60 minutes. Apollo repeats it without a prompt while its own session
  lives, and refuses banned users, so this needs no change there. End sessions after 15 minutes without a
  request. Background polling must not count as activity. Add "Sign out everywhere", and a
  `revoke-sessions ID` deploy command beside `purge-user`.
- **Watch for:** only failed *queries* send the visitor to sign-in ([web/src/main.tsx](web/src/main.tsx));
  an expired session during a button press must do so too, without losing the Plaid return page.
- **Files:** `server/db/migrations/007_session_idle.sql`, `server/src/sessions.ts`, `server/src/config.ts`,
  `server/src/routes/auth.ts`, `web/src/main.tsx`, `web/src/components/Navbar.tsx`, `deploy/apollo-subapp.sh`, tests.
- **Done when:** tests cover idle expiry, the 60-minute limit, sign-out everywhere and operator revocation;
  README states the limits and reasons.
- **Standards:** ASVS 7.1.1, 7.3.1, 7.3.2, 7.4.2, 7.4.5, 7.5.2, 8.3.2.

### SEC-05
**Multi-factor sign-in.** Decided in D1. Both sides are built; Budj.It's check is off until both are released.

- **Problem:** One stolen password opens every linked account's history.
- **Fix, Apollo SFS (the user's project):** [budjit_mfa_requirement.md](budjit_mfa_requirement.md) says what to build and what to send.
- **Fix, Budj.It:** With `MFA_REQUIRED=true`, ask Apollo's login page for multi-factor sign-in, read the result from the
  redeem reply, and refuse everything but sign-out and the profile page's setup section until it is satisfied. An absent or
  unreadable result counts as "not satisfied". With the setting off, nothing changes for users.
- **Also:** turn on multi-factor for every administrator of the server, Keycloak, Cloudflare and Plaid.
- **Done when:** tests cover off, on without setup, on without a recent check, on and satisfied, and a missing field.
- **Standards:** 16 CFR 314.4(c)(5); ASVS 6.3.3, 6.8.4, 7.5.3.

### SEC-06
**Encrypt financial data at rest.** Confirmed for the database, and on the server: its disk is not encrypted. **Terms** (section 6).

- **Problem:** Only Plaid access tokens and refresh tokens are encrypted. Balances, transactions, loans and
  holdings are plain columns ([002_banking.sql](server/db/migrations/002_banking.sql)). The disk is not
  encrypted, so anyone holding it or a copy of the Postgres folder can read them.
- **Until fixed:** keep `BUDJIT_PLAID_ENV` on `sandbox`, so that no real bank data reaches the disk.
- **Fix:** Encrypt the whole system disk (LUKS), with the rehearsed steps in [disk_encryption.md](disk_encryption.md). The database, `deploy/.env`, Docker's secrets and swap are all on
  it, so encrypting only the database folder would leave the keys readable. It
  covers a stolen disk and changes no code. It does not stop someone who controls the running server; for
  that, encrypt descriptions, merchant and account names with a key per user. Amounts and dates are used in
  SQL, so encrypting them means redesigning the queries.
- **Files:** none for the volume (operator work and a README section). For columns: `server/src/crypto.ts`,
  `server/src/plaid/refresh.ts`, `server/src/routes/`, and a migration.
- **Done when:** `status` reports both disks as encrypted on the server, and the result is recorded here.
- **Standards:** 16 CFR 314.4(c)(3); Plaid Developer Policy, Security; ASVS 14.2.4.

## Medium

### SEC-07
**Keep sign-in codes out of nginx logs.** Confirmed in configuration.

- **Problem:** [deploy/nginx.conf](deploy/nginx.conf) uses Apollo's `main` log format, which records
  the full URL. Every sign-in therefore logs `/api/v1/auth/handoff?state=…&code=…`, which
  [auth_handoff.md](auth_handoff.md) forbids. The risk is limited because a code works once and for 60 seconds.
- **Fix:** Define a `budjit` log format in the same file that uses `$request_method $uri` in place of
  `$request`, and leaves out the referrer. Use it in both server blocks. Delete existing logs on the host once.
- **Done when:** `nginx -t` passes, and a request with `?code=x` is logged without the query.
- **Standards:** ASVS 14.2.1, 16.2.5.

### SEC-08
**Move secrets out of environment variables.** Confirmed in configuration.

- **Problem:** [deploy/docker-stack.yml](deploy/docker-stack.yml) passes the database password, encryption
  key, Plaid secret and handoff secret as environment variables. Anyone who can run `docker service inspect`
  sees them, and so does every process in the container.
- **Fix:** Use Docker Swarm secrets, mounted as files, and let `loadConfig` accept `NAME_FILE` beside `NAME`.
  Secrets are immutable, so put a content hash in their names. Keep `purge-user` working, since it calls `loadConfig` too.
- **Files:** `deploy/docker-stack.yml`, `deploy/apollo-subapp.sh`, `server/src/config.ts`, tests.
- **Done when:** `docker service inspect` and `docker exec … env` show no secret; changing a value and
  redeploying takes effect; plain variables still work in development.
- **Standards:** ASVS 13.3.1; Plaid Developer Policy (credentials encrypted in storage).

### SEC-09
**Make the encryption key replaceable.** Confirmed in code. Do after SEC-08.

- **Problem:** One key seals bank tokens, session refresh tokens and sign-in cookies
  ([crypto.ts](server/src/crypto.ts)). Sealed values do not say which key made them, so after a suspected
  leak the only option is to relink every bank.
- **Fix:** Derive a separate key per purpose with HKDF. Add a new sealed-value version that carries a key ID,
  keep opening version 1, and allow one current key plus older ones. Add a `rotate-key` command that re-seals
  `connections.access_token_enc` in batches and can be resumed. It needs a cross-user database function;
  follow the narrow `SECURITY DEFINER` pattern in `002_banking.sql`.
- **Files:** `server/src/crypto.ts`, `server/src/config.ts`, `server/src/plaid/refresh.ts`, new
  `server/src/rotate-key.ts`, `server/db/migrations/008_key_rotation.sql`, `deploy/apollo-subapp.sh`, tests.
- **Done when:** tests show old values open, new ones use the new key, an interrupted rotation resumes, and
  the old key can then be removed. README explains when and how to rotate.
- **Standards:** ASVS 11.1.1, 11.2.2, 13.3.4.

### SEC-10
**Close port 8090 to everything but nginx.** From configuration; *check on host*.

- **Problem:** [deploy/docker-stack.yml](deploy/docker-stack.yml) publishes 8090 on every network
  interface. Docker's own firewall rules usually come before `ufw`, so a `ufw deny` may not apply. Anyone on the
  local network could then skip TLS, the country block and nginx's limits, and invent the client address the
  app trusts ([app.ts](server/src/app.ts), `trust proxy`).
- **Fix:** Have the deploy install a persistent rule in the `DOCKER-USER` chain that drops traffic to original
  port 8090 unless it arrives on loopback. Have `status` report whether the rule is present.
- **Done when:** another machine on the network cannot connect to 8090, the site and health check still
  work, and the rule survives a reboot. Record the result here.
- **Standards:** OWASP Top 10:2025 A02 (security misconfiguration).

### SEC-11
**Turn off unused sign-in methods in production.** Confirmed in code.

- **Problem:** The deploy enables password and redirect sign-in on Budj.It's Keycloak client
  ([apollo-subapp.sh](deploy/apollo-subapp.sh)), though production signs in only through Apollo. If the
  three handoff settings ever go missing, the server silently offers its own password form instead of stopping
  ([config.ts](server/src/config.ts), `loadHandoff`).
- **Fix:** Set `directAccessGrantsEnabled` and `standardFlowEnabled` to false, with no redirect URIs. When
  `NODE_ENV=production`, refuse to start without the handoff settings.
- **Watch for:** development uses the same client recipe; document how to create a development client. The
  future iOS app needs its own public client (SEC-25).
- **Done when:** a test shows production start-up fails without the handoff, and sign-in still works after a deploy.
- **Standards:** ASVS 10.4.4, 15.2.3.

### SEC-12
**Act on permission withdrawn at the bank or Plaid.** Confirmed in code. **Terms** (section 8).

- **Problem:** On `USER_PERMISSION_REVOKED`, [webhook.ts](server/src/plaid/webhook.ts) only asks the
  user to sign in again and keeps all data. `USER_ACCOUNT_REVOKED` is ignored, although
  [Plaid recommends](https://plaid.com/docs/api/items/#user_account_revoked) deleting that account's data.
- **Fix:** For a revoked account, delete that account's rows. For a revoked connection, stop fetching, tell
  the user, and offer "Reconnect" or "Remove and delete"; erase it after 30 days without an answer. Plaid says
  update mode may fail for a revoked connection, so offer a fresh link then. Also treat
  `USER_PERMISSION_REVOKED` as needing reconnection when an API call returns it (`RECONNECT` in `refresh.ts`).
- **Files:** `server/src/plaid/webhook.ts`, `server/src/plaid/refresh.ts`, `server/src/plaid/worker.ts`,
  `web/src/pages/Connections.tsx`, tests.
- **Done when:** signed test webhooks cover both cases, and replaying one is harmless.
- **Standards:** ASVS 14.2.7; Plaid Developer Policy, Prohibited Conduct (use only as the user authorized).

### SEC-13
**Let people export and erase their data themselves.** Confirmed in code. **Terms** (section 7).

- **Problem:** `GET /me/export` and `DELETE /me` exist ([me.ts](server/src/routes/me.ts)), but the website never
  uses them. People have to write in and wait.
- **Fix:** Add a profile page that belongs to Budj.It (`/profile`): linked banks, accepted terms and date, multi-factor
  status, export, sign out everywhere, and "Delete all my data" behind `ConfirmModal`. Link it from the navbar and the Banks page. Erasing must also work when Plaid is switched off:
  today it answers 503 and deletes nothing, so delete locally and tell the user to end access in the Plaid Portal.
- **Files:** `web/src/pages/Profile.tsx`, `web/src/main.tsx`, `web/src/pages/Connections.tsx`, `server/src/routes/me.ts`, tests.
- **Done when:** both actions work in a browser, the export contains no access tokens, and erasing signs the user out.
- **Standards:** ASVS 14.2.4. A recent sign-in check (ASVS 7.5.3) has to wait for SEC-05.

### SEC-14
**Collect less transaction history.** Confirmed in code. Decided in D4. **Terms** (section 3).

- **Problem:** Budj.It asks Plaid for 730 days, uses about 75, and never trims anything.
- **Fix:** Fetch by date range (`/transactions/get`): 90 days at first, then the past 14 days on each daily fetch. Someone
  who was away longer gets the days they missed as well, or their history would have a hole. "Load older" on an account
  fetches the 90 days before what is stored, for that account only, up to the one-year limit.
- **Limit set by Plaid:** history length is fixed when a bank is linked and
  [cannot be extended](https://plaid.com/docs/api/products/transactions/), so banks are linked with 365 days. Plaid gathers a year;
  Budj.It fetches and stores 90 days until asked for more. This also meets the 180 days Plaid recommends for recurring payments.
- **Done when:** tests cover the first load, the daily window, a gap, load older, the one-year limit and pending transactions
  that post; bills, pay and balance changes are unaffected.
- **Standards:** 16 CFR 314.4(c)(6)(ii); ASVS 14.2.7.

### SEC-15
**Automated checks and pinned builds.** Confirmed: the repository has no CI.

- **Problem:** Nothing runs tests or looks for vulnerable packages automatically. `node:22-alpine` in the
  [Dockerfile](Dockerfile) can change between builds, and package install scripts run during them.
- **Fix:** Add a GitHub Actions workflow with a Postgres service: type checks, all server tests, web build,
  `npm audit --omit=dev --audit-level=high`, secret scanning, and an SBOM. Give it read-only permissions and pin actions
  by commit. Pin the base image by digest, let Dependabot update packages and digests, and use
  `npm ci --ignore-scripts` if both builds still work. Write down how fast to patch: critical 7 days, high 30.
- **Files:** `.github/`, `Dockerfile`, `README.md`.
- **Done when:** the workflow passes with no skipped database suites, and a planted test secret makes it fail.
- **Standards:** ASVS 15.1.1, 15.1.2; 16 CFR 314.4(d); OWASP Top 10:2025 A03.

### SEC-16
**Written security program and incident plan.** Nothing found in the repository.

- **Problem:** There is no plan for a leak: who decides, how to cut access, whom to tell and by when.
- **Fix:** An agent can draft `incident_response.md`: turn off the site, end all sessions, replace the Plaid
  secret and encryption key, remove Plaid connections, work out who was affected from SEC-03, and notify. Include
  security@plaid.com (Plaid asks for prompt notice), users, state requirements, and the FTC within 30 days when 500 or
  more consumers' unencrypted information is involved. The user must name the responsible person, confirm contacts and rehearse it once.
- **Standards:** 16 CFR 314.4(a), (h), (j). Under 5,000 consumers, 314.6 waives the written incident plan (h),
  the written risk assessment (b)(1), scheduled testing (d)(2) and annual report (i), but not encryption, MFA, disposal or FTC notice.

## Low

### SEC-17
**Tie a saved Plaid Link run to its user.** Confirmed in code.
[Connections.tsx](web/src/pages/Connections.tsx) keeps the Link token in `localStorage`, and sign-out leaves it
there. On a shared browser, the next person opening `/plaid-oauth` could resume the previous person's run and
attach that bank to their own account. **Fix:** save the username and time with it, ignore it when either does not
match (30 minutes at most), use `sessionStorage` if bank redirects still return to the same tab, and clear it on
sign-out. **Done when:** a run saved by one user is not resumed by another. ASVS 14.3.1, 14.3.3.

### SEC-18
**Clear the browser on sign-out; add Permissions-Policy.** Confirmed by test: neither header is sent.
**Fix:** send `Clear-Site-Data: "cache", "storage"` from `/auth/logout`, and a `Permissions-Policy` that turns off camera,
microphone, geolocation and payment on every response. **Done when:** tests check both, and Plaid Link still opens. ASVS 14.3.1.

### SEC-19
**Check the token issuer.** Confirmed by test: a token signed by the right key but naming another issuer is accepted
([auth.ts](server/src/auth.ts)). Only that realm's keys are trusted, so this is defense in depth. **Fix:** require
`iss` to be `<KEYCLOAK_PUBLIC_URL>/realms/<realm>`. Compare with a real token before deploying, because a mismatch
rejects every Bearer request. **Done when:** a wrong or missing issuer gets 401.

### SEC-20
**Forward only Budj.It's own cookies.** Confirmed by running the pattern: [nginx.conf](deploy/nginx.conf) removes the
first `apollo_session` cookie, but a second one passes. That cookie carries an Apollo refresh token. **Fix:** build the
forwarded header from an allow-list (`__Host-budjit`, `budjit_handoff`, `budjit_flow`) using one `map` each. **Done when:**
requests with zero, one and two `apollo_session` cookies reach the app without any, and sign-in works.

### SEC-21
**Limit expensive requests per user.** Confirmed in code. `/connections/institutions` calls Plaid, and `/me/export` and
`DELETE /me` do heavy work, with only the shared limit of 300 per minute per address. **Fix:** add per-user limits like
`linkLimit` in [connections.ts](server/src/routes/connections.ts): 30 searches per minute, 5 exports and 5 erasures per hour.
**Done when:** tests get 429 past each limit.

### SEC-22
**Keep database values out of error logs.** Confirmed by test: Postgres puts the offending value in some messages
(`invalid input syntax for type bigint: "…"`), and [errors.ts](server/src/errors.ts) and `refresh.ts` log messages. **Fix:**
for errors carrying a Postgres code, log the code, table and constraint only. **Done when:** a test forces such an error and the value is not logged.

### SEC-23
**Respect expiry of Plaid's webhook keys.** Confirmed in code: [webhook.ts](server/src/plaid/webhook.ts) keeps a key until
restart, even after Plaid retires it. **Fix:** reject keys whose `expired_at` has passed, and fetch cached keys again after 24 hours.
**Done when:** a test with an expired key gets 401.

### SEC-24
**Encrypt internal connections.** Confirmed in configuration: Postgres, Keycloak and Apollo's redeem call use plain connections
on a Docker network created without encryption. All of these services are pinned to one machine, so nothing crosses a cable
today; other containers on that network are the exposure. **Fix:** document this limit and require TLS before any of them moves to another
machine. Turning on network encryption or Postgres TLS changes Apollo SFS, so ask first. ASVS 12.3.1, 12.3.3.

### SEC-25
**Requirements before the iOS app handles real data.** The app has no networking yet; its registration screen only collects input.
Before it does: remove in-app registration and password entry; sign in through the system browser with PKCE and a separate public Keycloak
client; keep tokens in the Keychain, this device only; add Face ID; hide balances in the app switcher; cache nothing in
plain text. Bans are not known to Keycloak, so SEC-04's check does not cover Bearer tokens: solve that first. The server already refuses to
link a bank with `terms_required` until the app shows `GET /api/v1/terms` and posts the acceptance.

**Decided otherwise on 2026-12-30:** the owner wants sign-in and sign-up forms inside the app. The app therefore sees
the password. It sends it only to Apollo SFS, keeps it in memory until Face ID is set up, and never stores it. What it gains:
no Bearer tokens (it uses the website's handoff and sessions, so SEC-04's limits apply), and a required passkey, so a stolen
password is not enough. Also done: Keychain on this device only, app lock, cover in the app switcher, nothing cached
on disk, terms before linking, `X-Background` on polling.

**Added on 2026-12-31:** signing in and up with Apple or Google, in the system's browser with PKCE, through Apollo's public
mobile client. Signing up this way disables the new Keycloak user until it is paid for, and refuses any user that could
already be someone's account, because an unpaid sign-up deletes its user.

**Added on 2027-01-01:** signing in and up with a passkey alone. The passkey needs Face ID, Touch ID or the passcode, so it counts
as both steps. Adding Face ID is confirmed with something other than what the person signed in with; emailed codes are
limited to one per account every 30 seconds and five tries. Someone who doesn't add Face ID within 10 minutes is signed out
by the app. Accepted by the owner: the sign-in form tells whether an email has an account (sign-up already did), and
Apollo's Keycloak client secret can now open a session for any user.

**Also added on 2027-01-01:** paying inside the app. Card data is typed into frames served by PayPal, in a web view that
cannot leave its page and keeps nothing; Apple Pay's token passes through Apollo unopened. PayPal's own page stays in the
system's sheet. With `SIGNUP_SANDBOX_ENABLED`, anyone can open an account with a test payment: it gets access to Budj.It's sandbox
but no premium, and the deploy refuses Plaid's production environment until that is off. Passwords can be reset with an emailed
8-digit code (five tries, one code a minute, ten a day); the second factor is still asked for. Sandbox and production data are kept
apart by row-level security, and only admins can switch, for their own session. Not tried against PayPal or on a device yet.

**Left:** apply all three Apollo SFS patches, the first of which also makes the handoff refuse banned and suspended accounts (until then it does
not, whatever Apollo's documentation says); set `BUDJIT_MFA_REQUIRED='true'`; try Face ID on a real device.

## Checked and sound

No work needed here; keep it this way.

- **Separation between users:** forced row-level security on every user table, set per transaction, with composite foreign
  keys. The server refuses to start with a database role that could bypass it. Tests cover cross-user access.
- **SQL and input:** every value is a parameter, and strict schemas reject unknown fields.
- **Bank tokens:** AES-256-GCM with a random nonce, bound to the row. Never returned, exported or logged.
- **Sessions:** 256-bit random tokens stored only as hashes; `__Host-`, HttpOnly, Secure, SameSite=Strict cookies.
- **Cross-site requests:** writes require the exact origin; sign-in is bound to the browser by `state`; redirects stay on the site.
- **Webhooks:** signature, age and body are verified before anything is read.
- **Browser:** the content policy allows no inline scripts and only Plaid as a third party. API responses are never cached.
- **Removing a bank:** access ends at Plaid first, then the data is deleted.
- **Container:** non-root, read-only file system, no Linux capabilities.
- **Packages and history:** `npm audit` reported no known vulnerabilities on 2026-12-23, and a pattern search of git history found no secrets.

## Done in this review

**Terms before linking.** Linking, reconnecting or adding accounts is refused by the server until the user accepts the current
terms, and the website asks at that moment. Acceptance is stored with the version, a fingerprint of the exact text and the time.
Connections made before this keep refreshing until their owner next links or reconnects one. Erasing a user's data also erases their acceptance.

## Standards used

- [OWASP ASVS 5.0.0](https://github.com/OWASP/ASVS/tree/v5.0.0), aiming for level 2 plus selected level 3 items, and [OWASP Top 10:2025](https://owasp.org/Top10/2025/0x00_2025-Introduction/).
- [FTC Safeguards Rule, 16 CFR 314.4](https://www.law.cornell.edu/cfr/text/16/314.4) and its [exceptions, 314.6](https://www.law.cornell.edu/cfr/text/16/314.6). Whether it applies is a legal question (D5), but Plaid's policy names it.
- [Plaid Developer Policy](https://plaid.com/developer-policy/), effective April 19, 2026.
- The CFPB's open banking rule (Section 1033) is [reported as blocked in court and being rewritten](https://www.openbankingtracker.com/guides/section-1033-status), so no task depends on it. Check again before a wide launch.
