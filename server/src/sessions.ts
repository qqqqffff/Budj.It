import type { Request, Response } from 'express';
import type { Config } from './config.js';
import { open, randomToken, seal, sha256 } from './crypto.js';
import type { Db } from './db.js';
import { GrantRejected, type Keycloak, type Tokens } from './keycloak.js';
import type { Identity, TokenVerifier } from './auth.js';

const secure = (config: Config) => config.publicUrl.startsWith('https://');
/** __Host- pins the cookie to this exact host: apollo-sfs.com neither sees nor sets it. */
const cookieName = (config: Config) => (secure(config) ? '__Host-budjit' : 'budjit');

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

  private context = (hash: Buffer) => `session:${hash.toString('hex')}`;
  private cookieOptions = () =>
    ({ httpOnly: true, secure: secure(this.config), sameSite: 'strict', path: '/' }) as const;

  async create(res: Response, tokens: Tokens): Promise<Identity> {
    const who = await this.verify(tokens.access_token, [this.config.keycloak.clientId]);
    const token = randomToken();
    const hash = sha256(token);
    await this.db.query(
      `INSERT INTO sessions (token_hash, user_id, username, roles, refresh_token_enc, access_expires_at, expires_at)
       VALUES ($1, $2, $3, $4, $5, now() + make_interval(secs => $6), now() + make_interval(secs => $7))`,
      [hash, who.userId, who.username, who.roles,
       seal(this.config.tokenKey, tokens.refresh_token, this.context(hash)),
       tokens.expires_in, tokens.refresh_expires_in],
    );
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
  async createFromIdentity(res: Response, who: Identity, seconds: number): Promise<void> {
    const token = randomToken();
    await this.db.query(
      `INSERT INTO sessions (token_hash, user_id, username, roles, refresh_token_enc, access_expires_at, expires_at)
       VALUES ($1, $2, $3, $4, NULL, now() + make_interval(secs => $5), now() + make_interval(secs => $5))`,
      [sha256(token), who.userId, who.username, who.roles, seconds],
    );
    res.cookie(cookieName(this.config), token, { ...this.cookieOptions(), maxAge: seconds * 1000 });
  }

  /** The signed-in user, renewing with Keycloak when the access token has lapsed. */
  async resolve(req: Request): Promise<Identity | null> {
    const token = readCookie(req, cookieName(this.config));
    if (!token) return null;
    const hash = sha256(token);
    const { rows } = await this.db.query(
      `SELECT user_id, username, roles, access_expires_at > now() + interval '5 seconds' AS fresh
         FROM sessions WHERE token_hash = $1 AND expires_at > now()`,
      [hash],
    );
    if (!rows[0]) return null;
    if (rows[0].fresh) return identity(rows[0]);
    return this.renew(hash);
  }

  /**
   * The realm allows each refresh token to be used once, so parallel requests
   * must not both spend it: the row lock makes the second wait and reuse.
   */
  private async renew(hash: Buffer): Promise<Identity | null> {
    const client = await this.db.connect();
    try {
      await client.query('BEGIN');
      const { rows } = await client.query(
        `SELECT *, access_expires_at > now() + interval '5 seconds' AS fresh
           FROM sessions WHERE token_hash = $1 FOR UPDATE`,
        [hash],
      );
      const row = rows[0];
      let who: Identity | null = null;
      if (row?.fresh) {
        who = identity(row);
      } else if (row && !row.refresh_token_enc) {
        // A handed-off session at its end: nothing to renew with.
        await client.query('DELETE FROM sessions WHERE token_hash = $1', [hash]);
      } else if (row) {
        try {
          const refresh = open(this.config.tokenKey, row.refresh_token_enc, this.context(hash));
          const tokens = await this.keycloak.refresh(refresh);
          who = await this.verify(tokens.access_token, [this.config.keycloak.clientId]);
          await client.query(
            `UPDATE sessions SET username = $2, roles = $3, refresh_token_enc = $4,
                    access_expires_at = clock_timestamp() + make_interval(secs => $5),
                    expires_at = clock_timestamp() + make_interval(secs => $6)
              WHERE token_hash = $1`,
            [hash, who.username, who.roles,
             seal(this.config.tokenKey, tokens.refresh_token, this.context(hash)),
             tokens.expires_in, tokens.refresh_expires_in],
          );
        } catch (err) {
          if (!(err instanceof GrantRejected)) throw err;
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

  async destroy(req: Request, res: Response): Promise<void> {
    const token = readCookie(req, cookieName(this.config));
    res.clearCookie(cookieName(this.config), this.cookieOptions());
    if (!token) return;
    const hash = sha256(token);
    const { rows } = await this.db.query(
      'DELETE FROM sessions WHERE token_hash = $1 RETURNING refresh_token_enc',
      [hash],
    );
    if (rows[0]?.refresh_token_enc) {
      const refresh = open(this.config.tokenKey, rows[0].refresh_token_enc, this.context(hash));
      await this.keycloak.logout(refresh).catch(() => {});
    }
  }
}

const identity = (row: { user_id: string; username: string; roles: string[] }): Identity => ({
  userId: row.user_id,
  username: row.username,
  roles: row.roles,
});
