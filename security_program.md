# Security program and incident plan

How Budj.It protects people's financial data, and what to do when something goes wrong. Written
assuming the FTC Safeguards Rule (16 CFR 314) applies. A lawyer has not confirmed it yet.

**Internal.** Users accept a version written for them, at the end of the terms ([server/src/terms.ts](server/src/terms.ts)).
What it promises must stay true: when this file changes, check that one.

## People

| Role | Who |
|---|---|
| Qualified Individual, responsible for this program (314.4(a)) | Apollo Rowe |
| Stand-in when they cannot be reached | Nobody yet. If Apollo Rowe cannot be reached, nobody can stop a break-in or unlock the server |
| Lawyer to call about a breach | Nobody yet. Find one before real bank accounts are linked |
| Address users write to | privacy@apollo-sfs.com |

## What is held, and where

| Data | Where | Kept for |
|---|---|---|
| Balances, transactions, loans, holdings | `budjit` database on Apollo's Postgres | One year, or until the bank, the user's data or the Apollo account is deleted |
| Plaid access tokens (encrypted) | Same database | Until the bank is removed |
| Security events: user ID, event, time, address | Same database, and the container's log | One year in the database |
| Encrypted backups | `/var/backups/budjit` on the manager | 30 days |
| Secrets | `deploy/.env` on the manager, and Docker secrets | Until replaced |
| Backup private key | **Off the server. Write down where:** | As long as any backup exists |
| Disk passphrase and key header, once the disk is encrypted | **Off the server. Write down where:** | As long as the disk is in use |

Outside companies that handle this data: Plaid (supplies it) and Cloudflare (carries the traffic). Review both
once a year (314.4(f)).

## Risks and what answers them

| Risk | Answer | Task in [security_review.md](security_review.md) |
|---|---|---|
| A stolen password | Multi-factor sign-in with an authenticator app or passkey (**built, not switched on yet**) | SEC-05 |
| A stolen session or shared computer | 15-minute and 60-minute limits, sign out everywhere | SEC-04 |
| A stolen disk or backup | Encrypted backups; an encrypted disk (**missing**, so no real bank data until [it is done](disk_encryption.md)) | SEC-01, SEC-06 |
| A leaked secret | Secrets kept out of the environment; replaceable keys | SEC-08, SEC-09 |
| One user seeing another's data | Row-level security in the database, tested | – |
| A vulnerable package | Automated checks; critical fixes in 7 days, high in 30 | SEC-15 |
| Data kept without need | Fetch only on visits, 90 days first, erase after a year | SEC-02, SEC-14 |
| An attack nobody notices | Security events, reviewed monthly | SEC-03 |

## Routine

| When | What |
|---|---|
| Every month | Read the security events for unusual sign-ins, exports and refusals. Install waiting updates |
| Every six months | Run a vulnerability scan (314.4(d)(2)). Restore a backup into an empty database |
| Every year | Penetration test (314.4(d)(2)). Review this file, who has administrator access, Plaid and Cloudflare. Replace secrets. Rehearse the plan below |
| When something big changes | Review the risks above before release |

With fewer than 5,000 consumers, 314.6 waives the written risk assessment, the scheduled scans and tests, the
written incident plan and the annual report. It does not waive encryption, multi-factor sign-in, disposal, or notice to the FTC.

## When something goes wrong

Signs: a user reports activity they do not recognize, a secret appears somewhere public, unusual events, a stolen
device, or a message from Plaid, Cloudflare or a researcher.

### 1. In the first hour: stop it

The Qualified Individual decides. If in doubt, turn the site off: that harms nobody.

Run these on the manager, from `apollo-sfs`:

```bash
docker service scale budjit_budjit=0                         # site off; data stays
sudo ./deploy.sh subapp budjit revoke-sessions USER_ID       # or sign out one person (site must be on)
```

Do not delete logs, containers or backups. Write down the time of everything you see and do.

### 2. Keep the evidence

- Copy the container's log, `/var/log/nginx/budjit.access.log` and the `security_events` table to another machine.
- Take a backup, and keep it out of the 30-day clean-up.

### 3. Replace what leaked

| If this leaked | Do this |
|---|---|
| Plaid secret | Replace it in the Plaid dashboard, then in `deploy/.env`, and deploy |
| `BUDJIT_TOKEN_KEY` | Follow "Replacing the encryption key" in the [README](README.md). If the database may have leaked too, the tokens themselves are known: replace the Plaid secret, then use the `--new-tokens` step there. Balances and transactions already read cannot be taken back |
| Database password, Keycloak client secret | Replace in `deploy/.env` and deploy |
| `HANDOFF_BUDJIT_SECRET` | Replace in Apollo's `.env`, then deploy Apollo's API and Budj.It |
| Someone's Apollo password | Reset it in Apollo SFS and revoke their Budj.It sessions |
| Backup private key | Make a new pair, take a new backup, and destroy the old backups |

### 4. Work out who was affected

From `security_events`: which users, from when, from which addresses, and whether data was exported. If you
cannot rule someone out, count them as affected.

### 5. Tell people

| Whom | When |
|---|---|
| Lawyer | At once, before other notices |
| Plaid, security@plaid.com | Promptly, when Plaid data or credentials may be involved |
| Affected users | Without unreasonable delay, as the terms promise. State law sets the deadline and the wording |
| State authorities | As each affected user's state requires. The lawyer decides |
| FTC | Within 30 days of discovery, when unencrypted information of 500 or more consumers is involved (314.4(j)). Encrypted data counts as unencrypted if the key was taken too |

Tell users what happened, which data, when, what you did, what they can do, and how to reach you. Do not
guess. Say what is not known yet.

### 6. Afterwards

Within two weeks, write down the cause, what worked, what did not, and the changes with dates. Add them to
[security_review.md](security_review.md), and update this file.

## Record

| Date | What | By |
|---|---|---|
| 2026-12-23 | Draft written | |
| 2026-12-28 | Responsible person named. Users' version added to the terms | |
