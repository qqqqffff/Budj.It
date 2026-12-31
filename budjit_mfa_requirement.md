# Multi-factor sign-in: what Budj.It needs from Apollo SFS

For whoever builds multi-factor authentication (MFA) in Apollo SFS. Budj.It shows people their bank
balances and transactions, so nobody should reach it with only a password. Apollo SFS owns
accounts and the login page, so MFA is built there. Budj.It asks for it and checks the result.

This extends the sign-in handoff in [auth_handoff.md](auth_handoff.md). Nothing in that contract changes.

<<<<<<< Updated upstream
**Status (2026-12-28):** both sides are built, with authenticator apps and passkeys. Budj.It's check is still switched off
(`MFA_REQUIRED=false`): see [Switching it on](#switching-it-on).
=======
**Status:** both sides are built, and Budj.It's is switched off (`MFA_REQUIRED=false`). Apollo SFS has authenticator apps and
passkeys (its `docs/mfa.md`). Budj.It accepts both since 2026-12-30: `"method"` may be `"totp"` or `"passkey"`, and where the text
below says that only an authenticator app counts, a passkey now does too.
>>>>>>> Stashed changes

## What the user sees

1. Someone without a Budj.It session opens Budj.It and is sent to Apollo's login page.
2. **MFA is set up:** they sign in with their second factor and land in Budj.It.
3. **MFA is not set up:** they sign in as today and land on **Budj.It's own profile page**, at its
   multi-factor section. Everything else in Budj.It is refused. A button there opens Apollo's MFA settings.
4. When they finish setting it up, Apollo sends them back and Budj.It opens normally.

So Apollo must **not** stop people without MFA at its login page when they are heading for Budj.It.
It signs them in and reports that MFA is missing.

## The contract

### 1. Budj.It asks for MFA on the login link

```
https://apollo-sfs.com/login?return=<callback URL>&mfa=required&mfa_max_age=43200
```

| Parameter | Meaning |
|---|---|
| `mfa=required` | Ask for the second factor before handing off, if the user has one set up |
| `mfa_max_age` | Seconds a previous MFA check stays good (43200 is 12 hours) |

- Someone **already signed in** to Apollo is asked for the second factor only, when their last check is
  missing or older than `mfa_max_age`. Today the login page skips straight to the handoff in that case.
- Social sign-in (Google, Apple, Microsoft) counts as the first factor. It needs the same second step.
- `return` is remembered in `sessionStorage` during social sign-in. Remember these two values with it.
- Without `mfa=required`, the login page behaves as Apollo decides.

Both parameters come from the browser and can be removed by the user. That is safe, because Budj.It
trusts only the server-to-server answer below.

### 2. Apollo reports the result when the code is redeemed

`POST /api/v1/auth/handoff/redeem` adds one field, `mfa`:

```json
{
  "user_id": "…", "username": "alice", "roles": ["premium"],
  "mfa": { "enrolled": true, "method": "totp", "verified_at": "2026-12-23T18:04:05Z" }
}
```

| Field | Value |
|---|---|
| `enrolled` | `true` when the user has a confirmed authenticator app or passkey. Emailed codes do not count |
| `method` | `"totp"` or `"passkey"` when one was used in this session, otherwise `null`, also after a recovery code. Budj.It accepts no other value |
| `verified_at` | RFC 3339 time of that check, or `null`. A check made in a different Apollo session must not be reported |

Record these values with the code when it is **issued**, like `roles`.

| Apollo answers | Budj.It does |
|---|---|
| `enrolled: false` | Opens only its profile page, at the multi-factor section |
| `enrolled: true`, checked within `mfa_max_age` | Opens normally |
| `enrolled: true`, but `method` is neither `"totp"` nor `"passkey"`, or `verified_at` is null or too old | Sends the user back to the login link above |
| No `mfa` field, or one it cannot read | Refuses access. It never assumes MFA happened |

### 3. The setup page

```
https://apollo-sfs.com/client/profile?section=mfa&return=<URL on budjit.apollo-sfs.com>
```

- Scroll to and focus the MFA settings.
- Validate `return` with the existing `parseHandoffReturn` allow-list. After setup, go there **without**
  adding a `code`: Budj.It starts a new handoff itself.
- Confirming a new factor counts as an MFA check, so the user is not asked twice.

If the page ends up at another address, change `APOLLO_MFA_SETUP_URL` in Budj.It's deploy. No code changes.

## What to build in Apollo SFS

**Factors:** an authenticator app (TOTP) or a passkey, checked with a fingerprint, face or PIN (user verification).

**Emailed codes do not count.** Apollo resets passwords by email, so someone who controls the mailbox would hold
both factors, and NIST SP 800-63B-4 prohibits email for this. If Apollo offers emailed codes for its own use,
it must report those users to Budj.It as `enrolled: false` unless they also have an authenticator app or a passkey.

**Rules**

- [ ] Each code works once and belongs to a 30-second step.
- [ ] Limit wrong codes per account, not only per address. Generate secrets with a secure random source.
- [ ] Encrypt authenticator secrets at rest. Never log secrets or codes.
- [ ] A factor counts as set up only after the user has entered one valid code from it.
- [ ] Ask for the password and a current factor before adding, changing or removing a factor, and email the user about each change.
- [ ] Give one-time recovery codes at setup. Password reset must not remove or skip MFA.
- [ ] Every way of signing in to an account with MFA asks for it: web, mobile, social, and password sign-in to any Keycloak client.
- [ ] Record setup, removal, success and failure in the audit log.
- [ ] Never show a Keycloak page, as today.

**Where it touches today's code**

| Piece | Where |
|---|---|
| Password sign-in, social callback, mobile sign-in | `api/routes/auth/login.go`, `social_callback.go`, `mobile.go` |
| Identity stored with the code, and the redeem reply | `api/routes/services/handoff.go`, `api/routes/auth/handoff.go` |
| Login page and remembered return target | `frontend/src/routes/login.tsx`, `frontend/src/utils/handoff.ts`, `frontend/src/routes/_auth.tsx` |
| Setup section | `frontend/src/routes/_auth.client/profile.tsx` |

## Later: passkeys instead of the password

A passkey is the second step after the password today. To use one *instead* of the password, Apollo's API needs another way
to get its Keycloak tokens, because it now sends the user's password for them, and no Keycloak page may show. Plan this
separately.

## How to test it together

| Case | Expected |
|---|---|
| No MFA set up | Lands on Budj.It's profile page at the multi-factor section; other pages and API calls are refused |
| Sets MFA up from there | Returns to Budj.It without another prompt |
| Signs in with an authenticator code | Budj.It opens |
| Signs in with a passkey | Budj.It opens |
| Signs in with a recovery code | Taken to Apollo's profile page to set up a new factor |
| Has only emailed codes set up | Treated as no MFA set up |
| Already signed in to Apollo, never checked | Asked for the second factor only, then Budj.It opens |
| Last check 13 hours ago | Asked again |
| Google sign-in with MFA set up | Asked for the second factor, then Budj.It opens |
| `mfa` parameters removed from the link by hand | Budj.It still refuses |
| Removes their last factor in Apollo | Budj.It asks for setup at its next sign-in, within 60 minutes |

## Switching it on

1. Release MFA in Apollo SFS, with the `mfa` field in the redeem reply. Budj.It ignores the field while its check is off.
2. Deploy a Budj.It that accepts passkeys (`ACCEPTED_METHODS` in `server/src/mfa.ts`), and set up a factor on your own account.
3. Set `BUDJIT_MFA_REQUIRED='true'` in Budj.It's `deploy/.env`, and deploy Budj.It.
4. Everyone is asked at their next sign-in, within 60 minutes. To undo, set it back to `'false'` and deploy.

Do not do step 3 first: Budj.It would refuse everyone.
