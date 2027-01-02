import type { Request, Response } from 'express';
import type pg from 'pg';
import type { Identity, SignedIn, TokenVerifier } from './auth.js';
import type { Config } from './config.js';
import { CannotOpen, open, randomToken, seal, sha256 } from './crypto.js';
import { type Environment, withUser, type Db } from './db.js';
import { describeError } from './errors.js';
import { recordEvent } from './events.js';
import { GrantRejected, type Keycloak, type Tokens } from './keycloak.js';

/** A session ends this long after its last request that was not background polling. */
const IDLE = "interval '15 minutes'";
/** Activity is written down at most this often, so a session can end up to this much early. */
const TOUCH_EVERY = "interval '1 minute'";

const secure = (config: Config) => config.publicUrl.startsWith('https://');
/** __Host- pins the cookie to this exact host: apollo-sfs.com neither sees nor sets it. */
const cookieName = (config: Config) => (secure(config) ? '__Host-budjit' : 'budjit');
const context = (hash: Buffer) => `session:${hash.toString('hex')}`;

export function readCookie(req: Request, name: string): string | undefined {
  for (const part of (req.headers.cookie ?? '').split(';')) {
    const eq = part.indexOf('=');
    if (eq > 0 && part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim();
  }
  return undefined;
}

export class Sessions {
  constructor(
    private config: Config,
    private db: Db,
    private keycloak: Keycloak,
    private verify: TokenVerifier,
  ) {}

  private cookieOptions = () =>
    ({ httpOnly: true, secure: secure(this.config), sameSite: 'strict', path: '/' }) as const;

  async create(req: Request, res: Response, tokens: Tokens): Promise<Identity> {
    const who = await this.verify(tokens.access_token, [this.config.keycloak.clientId]);
    const token = randomToken();
    const hash = sha256(token);
    await withUser(this.db, who.userId, async (c) => {
      await c.query(
        `INSERT INTO sessions (token_hash, user_id, username, roles, refresh_token_enc, access_expires_at, expires_at)
         VALUES ($1, $2, $3, $4, $5, now() + make_interval(secs => $6), now() + make_interval(secs => $7))`,
        [hash, who.userId, who.username, who.roles,
         seal(this.config.tokenKeys, 'session-token', tokens.refresh_token, context(hash)),
         tokens.expires_in, tokens.refresh_expires_in],
      );
      await recordEvent(c, { event: 'signed_in', userId: who.userId, ip: req.ip });
    });
    res.cookie(cookieName(this.config), token, {
      ...this.cookieOptions(),
      maxAge: tokens.refresh_expires_in * 1000,
    });
    return who;
  }

  /**
   * A session for someone Apollo SFS signed in (see apollo.ts). It holds no
   * Keycloak token, so it is never renewed: it ends after `seconds`, and the
   * next visit is handed off again with fresh roles.
   */
  async createFromIdentity(req: Request, res: Response, who: SignedIn, seconds: number): Promise<void> {
    const token = randomToken();
    await withUser(this.db, who.userId, async (c) => {
      await c.query(
        `INSERT INTO sessions (token_hash, user_id, username, roles, access_expires_at, expires_at,
                               mfa_enrolled, mfa_method, mfa_verified_at, testing, testing_until)
         VALUES ($1, $2, $3, $4, now() + make_interval(secs => $5), now() + make_interval(secs => $5), $6, $7, $8, $9, $10)`,
        [sha256(token), who.userId, who.username, who.roles, seconds,
         who.mfa?.enrolled ?? null, who.mfa?.method ?? null, who.mfa?.verifiedAt ?? null,
         who.testing !== undefined, who.testing?.until ?? null],
      );
      await recordEvent(c, { event: 'signed_in', userId: who.userId, ip: req.ip });
    });
    res.cookie(cookieName(this.config), token, { ...this.cookieOptions(), maxAge: seconds * 1000 });
  }

  /** The signed-in user, renewing with Keycloak when the access token has lapsed. */
  async resolve(req: Request): Promise<SignedIn | null> {
    const token = readCookie(req, cookieName(this.config));
    if (!token) return null;
    const hash = sha256(token);
    const { rows } = await this.db.query(
      `SELECT *, access_expires_at > now() + interval '5 seconds' AS fresh,
              last_seen_at < now() - ${TOUCH_EVERY} AS touch
         FROM sessions WHERE token_hash = $1 AND expires_at > now() AND last_seen_at > now() - ${IDLE}`,
      [hash],
    );
    const row = rows[0];
    if (!row) return null;
    const who = row.fresh ? signedIn(row) : await this.renew(hash);
    // The website's own polling must not keep an abandoned page signed in.
    if (who && row.touch && req.get('x-background') !== '1') {
      // An update, so a session revoked in the meantime stays gone.
      await this.db.query('UPDATE sessions SET last_seen_at = now() WHERE token_hash = $1', [hash]);
    }
    return who;
  }

  /**
   * The realm allows each refresh token to be used once, so parallel requests
   * must not both spend it: the row lock makes the second wait and reuse. A
   * revocation waits for the lock too, and then deletes the renewed row.
   */
  private async renew(hash: Buffer): Promise<SignedIn | null> {
    const client = await this.db.connect();
    try {
      await client.query('BEGIN');
      const { rows } = await client.query(
        `SELECT *, access_expires_at > now() + interval '5 seconds' AS fresh
           FROM sessions WHERE token_hash = $1 FOR UPDATE`,
        [hash],
      );
      const row = rows[0];
      let who: SignedIn | null = null;
      if (row?.fresh) {
        who = signedIn(row);
      } else if (row && !row.refresh_token_enc) {
        // A handed-off session at its end: nothing to renew with.
        await client.query('DELETE FROM sessions WHERE token_hash = $1', [hash]);
      } else if (row) {
        try {
          const refresh = open(this.config.tokenKeys, 'session-token', row.refresh_token_enc, context(hash));
          const tokens = await this.keycloak.refresh(refresh);
          who = await this.verify(tokens.access_token, [this.config.keycloak.clientId]);
          await client.query(
            `UPDATE sessions SET username = $2, roles = $3, refresh_token_enc = $4,
                    access_expires_at = clock_timestamp() + make_interval(secs => $5),
                    expires_at = clock_timestamp() + make_interval(secs => $6)
              WHERE token_hash = $1`,
            [hash, who.username, who.roles,
             seal(this.config.tokenKeys, 'session-token', tokens.refresh_token, context(hash)),
             tokens.expires_in, tokens.refresh_expires_in],
          );
        } catch (err) {
          // Sealed with a key that has since been removed: signing in again is all it takes.
          if (!(err instanceof GrantRejected || err instanceof CannotOpen)) throw err;
          who = null;
          await client.query('DELETE FROM sessions WHERE token_hash = $1', [hash]);
        }
      }
      await client.query('COMMIT');
      return who;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  /** Switches this session, and no other, to an environment. False for a Bearer token, which has no session. */
  async switchTo(req: Request, environment: Environment): Promise<boolean> {
    const token = readCookie(req, cookieName(this.config));
    if (!token || req.get('authorization')) return false;
    const { rowCount } = await this.db.query(
      'UPDATE sessions SET environment = $2 WHERE token_hash = $1 AND user_id = $3', [sha256(token), environment, req.userId]);
    return rowCount === 1;
  }

  /** Ends this browser's session. */
  async destroy(req: Request, res: Response): Promise<void> {
    const token = readCookie(req, cookieName(this.config));
    this.forget(res);
    if (!token) return;
    const { rows } = await this.db.query('DELETE FROM sessions WHERE token_hash = $1 RETURNING *', [sha256(token)]);
    if (!rows[0]) return;
    await recordEvent(this.db, { event: 'signed_out', userId: rows[0].user_id, ip: req.ip });
    await endAtKeycloak(this.config, this.keycloak, rows);
  }

  /** Ends all of the caller's sessions, on every device. */
  async destroyAll(req: Request, res: Response): Promise<void> {
    await revokeSessions(this.config, this.db, this.keycloak, req.userId, req.ip);
    this.forget(res);
  }

  /** Has the browser drop the cookie and whatever the website saved. */
  forget(res: Response): void {
    res.clearCookie(cookieName(this.config), this.cookieOptions());
    // The cookie goes by name above; "cookies" here would reach all of apollo-sfs.com.
    res.set('Clear-Site-Data', '"cache", "storage"');
  }
}

/** Ends every session of a user and returns how many there were. */
export async function revokeSessions(config: Config, db: Db, keycloak: Keycloak, userId: string, ip?: string): Promise<number> {
  const rows = await withUser(db, userId, async (c: pg.PoolClient) => {
    const deleted = await c.query('DELETE FROM sessions WHERE user_id = $1 RETURNING *', [userId]);
    await recordEvent(c, { event: 'sessions_revoked', userId, ip });
    return deleted.rows;
  });
  await endAtKeycloak(config, keycloak, rows);
  return rows.length;
}

/** Best effort: the sessions are already gone here, whatever Keycloak answers. */
async function endAtKeycloak(config: Config, keycloak: Keycloak, rows: { token_hash: Buffer; refresh_token_enc: Buffer | null }[]) {
  await Promise.all(rows.map(async (row) => {
    if (!row.refresh_token_enc) return;
    try {
      await keycloak.logout(open(config.tokenKeys, 'session-token', row.refresh_token_enc, context(row.token_hash)));
    } catch (err) {
      console.error('could not end a session at Keycloak:', describeError(err));
    }
  }));
}

const signedIn = (row: pg.QueryResultRow): SignedIn => ({
  userId: row.user_id,
  username: row.username,
  roles: row.roles,
  mfa: row.mfa_enrolled === null ? undefined
    : { enrolled: row.mfa_enrolled, method: row.mfa_method, verifiedAt: row.mfa_verified_at },
  testing: row.testing ? { until: row.testing_until } : undefined,
  environment: row.environment ?? undefined,
});
