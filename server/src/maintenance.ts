import type { Keyring } from './crypto.js';
import { type Environment, everywhere, withUser, type Db } from './db.js';
import type { Directory } from './keycloak.js';
import { describePlaidError, type Plaids } from './plaid/client.js';
import { warnUnreadableTokens } from './plaid/rotation.js';
import { removeConnection } from './routes/connections.js';
import { purgeUser } from './routes/me.js';

export interface MaintenanceDeps {
  db: Db;
  tokenKeys: Keyring;
  /** Real banks of an environment that is missing here are kept, as access to them could not be ended. */
  plaids: Plaids;
}

/** Erases what is past its time. None of this fetches anything from a bank. */
export class Maintenance {
  private timers: NodeJS.Timeout[] = [];
  private running = new Set<Promise<void>>();

  constructor(private deps: MaintenanceDeps, private directory?: Directory) {}

  start(): void {
    this.every(24 * 3_600_000, 'daily clean-up', () => dailyCleanup(this.deps));
    this.every(24 * 3_600_000, 'bank token check', () => warnUnreadableTokens(this.deps.db, this.deps.tokenKeys));
    const { directory } = this;
    if (directory) this.every(60_000, 'deleted account check', () => checkDeletedAccounts(this.deps, directory));
  }

  async stop(): Promise<void> {
    for (const timer of this.timers) clearInterval(timer);
    await Promise.all(this.running);
  }

  /** Runs now and then regularly, never twice at once. */
  private every(ms: number, name: string, job: () => Promise<void>): void {
    let current: Promise<void> | undefined;
    const run = () => {
      if (current) return;
      const started = job()
        .catch((err) => console.error(`${name} failed: ${describePlaidError(err)}`))
        .finally(() => {
          current = undefined;
          this.running.delete(started);
        });
      current = started;
      this.running.add(started);
    };
    this.timers.push(setInterval(run, ms));
    run();
  }
}

/** Runs each step even when another fails; whatever is left is picked up the next time. */
async function attempt(what: string, step: () => Promise<unknown>): Promise<void> {
  try {
    await step();
  } catch (err) {
    console.error(`${what} failed: ${describePlaidError(err)}`);
  }
}

/** Applies the one-year limits, and the 30 days after permission was withdrawn. */
export async function dailyCleanup({ db, tokenKeys, plaids }: MaintenanceDeps): Promise<void> {
  await attempt('deleting old records', () => db.query('SELECT delete_expired_records()'));
  await attempt('deleting old security events', () => db.query('SELECT delete_old_security_events()'));

  await attempt('erasing withdrawn connections', async () => {
    const { rows } = await db.query('SELECT id, user_id FROM expired_revocations()');
    for (const { id, user_id } of rows) {
      await attempt(`erasing withdrawn connection ${id}`, async () => {
        // Asked again, as the user may have reconnected since the list was made.
        const { rows: [found] } = await withUser(db, everywhere(user_id), (c) => c.query<{ environment: Environment }>(
          "SELECT environment FROM connections WHERE id = $1 AND status = 'revoked'", [id]));
        const plaid = found && plaids[found.environment];
        if (plaid) await removeConnection({ db, plaid, tokenKeys, environment: found.environment }, user_id, id);
      });
    }
  });

  await attempt('erasing inactive users', async () => {
    await db.query('SELECT register_users()');
    const { rows } = await db.query('SELECT user_id FROM inactive_users()');
    for (const { user_id } of rows) {
      await attempt(`erasing inactive user ${user_id}`, async () => {
        const { rows: still } = await db.query('SELECT 1 FROM inactive_users() WHERE user_id = $1', [user_id]);
        if (still[0]) await purgeUser(db, tokenKeys, plaids, user_id, { event: 'inactive_erased' });
      });
    }
  });
}

/**
 * More than a couple of accounts, and more than a tenth of them, do not vanish
 * within a minute, nor do all of them. That is a Keycloak that lost its users.
 */
const implausible = (known: number, gone: number) =>
  gone > 1 && (gone === known || (gone > 2 && gone > known / 10));

/** Users already logged as unknown to this Keycloak: once per start is enough. */
const reported = new Set<string>();

/**
 * Apollo SFS does not say when an account is deleted, so Keycloak is asked.
 * Erasing cannot be undone: it takes two passes in a row that find an account
 * missing, and Directory.missing() throws unless every answer was clear. Only a
 * Keycloak that once found someone can report them gone: one that was rebuilt or
 * restored gives everybody new IDs, and would otherwise erase all from before.
 */
export async function checkDeletedAccounts({ db, tokenKeys, plaids }: MaintenanceDeps, directory: Directory): Promise<void> {
  await db.query('SELECT register_users()');
  const { rows: users } = await db.query('SELECT user_id, missing_since, seen_by FROM known_users()');
  if (users.length === 0) return;
  const answer = await directory.missing(users.map((u) => u.user_id));
  const gone = new Set(answer.gone);
  for (const { user_id } of users.filter((u) => u.seen_by !== answer.askedAs)) {
    if (!gone.has(user_id)) {
      await attempt(`noting user ${user_id}`, () => withUser(db, user_id, (c) =>
        c.query('UPDATE visits SET seen_by = $1, missing_since = NULL', [answer.askedAs])));
    } else if (!reported.has(user_id)) {
      reported.add(user_id);
      console.error(`user ${user_id} is not in Keycloak, but this Keycloak never knew them, so nothing was erased. `
        + 'If the account was deleted, use purge-user.');
    }
  }
  const known = users.filter((u) => u.seen_by === answer.askedAs);
  for (const id of gone) if (!known.some((u) => u.user_id === id)) gone.delete(id);
  if (implausible(known.length, gone.size)) {
    console.error(`ACCOUNT DELETION CHECK STOPPED: Keycloak does not find ${gone.size} of ${known.length} users at once. `
      + 'Nobody was erased. If they really were deleted, erase each with purge-user.');
    return;
  }

  for (const { user_id, missing_since } of known) {
    if (!gone.has(user_id) && !missing_since) continue;
    await attempt(`checking user ${user_id}`, async () => {
      const confirmed = await withUser(db, user_id, async (c) => {
        if (!gone.has(user_id)) {
          await c.query('UPDATE visits SET missing_since = NULL');
          return false;
        }
        // Harmless if wrong, as signing in again is all it takes; if right, it ends access now.
        await c.query('DELETE FROM sessions WHERE user_id = $1', [user_id]);
        // The age keeps two replicas from counting the same minute twice. A visit clears missing_since.
        const { rows } = await c.query(
          `UPDATE visits SET missing_since = COALESCE(missing_since, now())
           RETURNING missing_since < now() - interval '45 seconds' AS confirmed`,
        );
        return rows[0]?.confirmed === true;
      });
      // If Plaid cannot be reached this throws and keeps the rows; the next pass tries again.
      if (confirmed) await purgeUser(db, tokenKeys, plaids, user_id, { event: 'account_deleted' });
    });
  }
}
