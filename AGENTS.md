# Notes for agents working on Budj.It

Budj.It is a sub-application of Apollo SFS: same accounts, same look, its own repository,
database, Swarm stack and Keycloak client. Read [README.md](README.md) for how it runs and deploys.

## Design: follow `app_design_guidelines.md`

Every screen must follow [app_design_guidelines.md](app_design_guidelines.md), the platform's
design contract extracted from Apollo SFS. A user moving between Apollo SFS and Budj.It should
not notice a seam. In practice:

- **Use the existing recipes, not new styles.** `web/src/index.css` defines the §3 class
  recipes (`.card`, `.btn-primary`, `.btn-secondary`, `.btn-danger`, `.link`, `.input`,
  `.label`, `.page-title`, `.amount`, `.th`); `web/src/components/ui.tsx` has the shared
  pieces (`Section`, `Banner`/`Notice`/`ErrorNote`, `Badge`, `ConfirmModal`, `PageSkeleton`,
  `usePageTitle`). Reach for these before writing classes by hand.
- **Tailwind defaults only.** Blue (`blue-600`) is the only accent; green/amber/red only carry
  meaning and always come with an icon, sign or words. No custom palette, no web fonts, no
  dark mode in Budj.It alone. Chart colors come from the §2 categorical list (`--series-*`).
- **Money** is `text-gray-900` with `tabular-nums`; only deltas and status get a color.
  Negative amounts use a leading `−` and are not red by default.
- **Chrome is shared, content is ours.** The navbar (`components/Navbar.tsx`) and the
  application switcher (`components/AppsMenu.tsx`) mirror Apollo SFS's `_auth.tsx` and
  `AppsMenu.tsx`. Keep `web/src/config/apps.ts` in sync with Apollo's
  `frontend/src/config/apps.ts` (`SUB_APPS`), with Apollo SFS listed first.
- **Patterns:** one page title per page and `<Page> · Budj.It` tab titles (never account
  data); skeletons rather than spinners while loading; destructive actions behind
  `ConfirmModal` naming the object; sentence case, "Sign in / Sign out"; icons from
  `react-icons/md`; WCAG AA, visible focus, `aria-label` on icon-only buttons.
- **Changing the system** (a token, a component recipe, the navbar) is a platform change:
  it belongs in Apollo SFS's guidelines and frontend first, then here. Don't fork the look
  in Budj.It.

## Sign-in: Apollo SFS's login page, then back

The website has no login screen of its own in production. A visitor without a session is sent
to `https://apollo-sfs.com/login?return=…` and comes back with a one-time code that the server
redeems with Apollo (see [auth_handoff.md](auth_handoff.md) for the contract). The pieces:
`server/src/apollo.ts` (redeem), `server/src/routes/auth.ts` (`/auth/start`, `/auth/handoff`),
`web/src/signin.ts` (where the website sends signed-out visitors). Keep the `state` check, never
log codes, cookies or the handoff secret, and never show a Keycloak page. Budj.It's own password
and social sign-in exist only for local development, when `APOLLO_*` / `HANDOFF_SECRET` are unset.

**The iOS app** has its own sign-in and sign-up forms, which talk to Apollo SFS's API directly
([Budj.It/Account/](Budj.It/Account/)). It then takes the same handoff as a browser
([Handoff.swift](Budj.It/API/Handoff.swift)), so the server has no second way in. Apple and Google
sign-in use Apollo's public mobile Keycloak client with PKCE ([SocialSignIn.swift](Budj.It/Account/SocialSignIn.swift)), as
Apollo's own app does; those tokens are renewed at Keycloak, not by Apollo's API. Never store the password. What confirms adding Face ID is Apollo's decision (`confirm_with`); don't work it out in the app. Face ID or
Touch ID (an Apollo passkey) is required of everyone, and so is unlocking the app.

## Boundaries with Apollo SFS

- Never modify Apollo SFS's API (`/home/apollo/apollo-sfs/api`) for Budj.It. The apps stay
  logically separate; integration goes through Budj.It's deploy scripts
  (`deploy/apollo-subapp.sh`), which read what they need (such as `HANDOFF_BUDJIT_SECRET`) from
  Apollo's `.env`.
- One exception, agreed by the owner on 2026-12-30: sign-up that pays first, for the iOS app (since 2026-12-31 also
  with Apple or Google). It is delivered as
  [patches/apollo-sfs-paid-signup.patch](patches/apollo-sfs-paid-signup.patch), to be applied in the Apollo SFS repository.
  A second one, agreed on 2027-01-01: signing in and up with a passkey alone, and emailed codes for accounts with a password.
  It is [patches/apollo-sfs-passkey-login.patch](patches/apollo-sfs-passkey-login.patch), on top of the first.
  A third, asked for on 2027-01-01: card and Apple Pay in the app, test payments and testing accounts, and password reset by code.
  It is [patches/apollo-sfs-testing-checkout.patch](patches/apollo-sfs-testing-checkout.patch), on top of the second.
- Budj.It's stack shares Apollo's overlay network: address Apollo's services by their
  fully-qualified names (`apollo-sfs_api`), and never name a Budj.It service `api` or `frontend`.

## Terms and user data

- [server/src/terms.ts](server/src/terms.ts) tells users what is collected, stored, shared and deleted.
  If your change makes any of it untrue, update the text and its `version` in the same change. That includes its two
  `documents`, the users' versions of [security_program.md](security_program.md) and
  [security_review.md](security_review.md). Never publish those files themselves: they name weak spots.
- Every route that links or widens a bank connection must stay behind the `accepted` check in
  `server/src/routes/connections.ts`.
- Banks are fetched only after a visit (`POST /visits`) or when the user asks. Never add a scheduled fetch.
- Requests the website makes by itself, such as polling, send `X-Background: 1`, so that they do not keep an idle
  session alive.
- Account data belongs to one of Plaid's environments. Use `withUser(db, req.scope, …)` for it; with only a user ID those tables
  look empty. `everywhere(userId)` sees both, and is only for erasing, exporting and key rotation. A new table of account data
  needs the `environment` column and the restrictive policy of `009_environments.sql`.
- While Plaid is in sandbox, the app pays through PayPal's sandbox and says so on every step. It must never open a real payment in
  a checkout that says it is a test, or the reverse (`CheckoutOrder.check`). A test payment never gives premium.
- After Budj.It's session ends the app offers Face ID alone (`SignInModel.resume`) while Apollo's refresh token is good. That is always
  a passkey check by Apollo, never only the device's own. An expired refresh token shows an alert and every way to sign in.
- PayPal's own pages only open in the system's sheet, never in a web view: PayPal forbids it. Card data stays in PayPal's fields.
- Multi-factor sign-in is enforced in `requireAuth` ([server/src/auth.ts](server/src/auth.ts)) and only an authenticator
  app or a passkey counts, never an emailed code. New routes go behind it, unless someone without a second factor must reach them.
- Record sign-ins, access changes, exports and erasures with [server/src/events.ts](server/src/events.ts). Events and logs
  never hold names, amounts, institutions, tokens or codes; log errors with `describeError` or `describePlaidError`.
- A new table with user data needs `user_id`, forced row-level security, a place in the export and in `purgeUser`, and a
  time after which its rows are deleted.
- Security work is tracked in [security_review.md](security_review.md); update its status table.

## Checks before handing work back

```bash
cd server && npx tsc --noEmit -p tsconfig.test.json && TEST_DATABASE_URL=postgres://… npm test
cd web && npm run build
```
