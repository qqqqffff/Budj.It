import { setTimeout as sleep } from 'node:timers/promises';
import { CannotOpen, type Keyring, open, seal } from '../crypto.js';
import { type Environment, everywhere, withUser, type Db } from '../db.js';
import { accessWithdrawn, describePlaidError, plaidErrorCode, type Plaids } from './client.js';
import { tokenContext } from './refresh.js';

interface Row { id: string; user_id: string }

/** Each batch starts after the last ID of the one before, so a row that cannot be done is not met twice. */
async function* inBatches(db: Db, sql: string, arg: unknown): AsyncGenerator<Row> {
  let after: string | null = null;
  for (;;) {
    const { rows }: { rows: Row[] } = await db.query(sql, [arg, after]);
    if (!rows.length) return;
    yield* rows;
    after = rows.at(-1)!.id;
  }
}
const sealedOtherwise = (db: Db, keys: Keyring) =>
  inBatches(db, 'SELECT id, user_id FROM connections_sealed_otherwise($1, $2, 100)', keys.header);

const sealToken = (keys: Keyring, token: string, id: string) => seal(keys, 'bank-token', token, tokenContext(id));
/** Undefined when no configured key opens it. */
function openToken(keys: Keyring, sealed: Buffer, id: string): string | undefined {
  try {
    return open(keys, 'bank-token', sealed, tokenContext(id));
  } catch (err) {
    if (err instanceof CannotOpen) return undefined;
    throw err;
  }
}

/**
 * Seals every bank token again with the current key. Each one is its own
 * transaction and leaves the list once done, so this can be stopped and run again
 * at any time. `left` is counted at the end: the old keys can go when it is 0.
 */
export async function resealTokens(db: Db, keys: Keyring, stop?: AbortSignal) {
  const unreadable: string[] = [];
  let resealed = 0;
  for await (const { id, user_id } of sealedOtherwise(db, keys)) {
    if (stop?.aborted) break;
    await withUser(db, everywhere(user_id), async (c) => {
      const { rows: [row] } = await c.query('SELECT access_token_enc FROM connections WHERE id = $1', [id]);
      if (!row) return; // removed meanwhile
      const token = openToken(keys, row.access_token_enc, id);
      if (token === undefined) {
        unreadable.push(id);
        return;
      }
      // Only over the value just read: a newer token must not be replaced by this one.
      const { rowCount } = await c.query(
        'UPDATE connections SET access_token_enc = $2 WHERE id = $1 AND access_token_enc = $3',
        [id, sealToken(keys, token, id), row.access_token_enc]);
      resealed += rowCount!;
    });
  }
  let left = 0;
  for await (const _ of sealedOtherwise(db, keys)) left++;
  return { resealed, unreadable, left };
}

/**
 * Has Plaid replace every token it issued before `before`, for when the tokens
 * themselves may be known to someone. Plaid ends the old token as it answers, so
 * if this process dies before the new one is stored, that bank must be linked
 * again. Hence one at a time, and the write is repeated if the database fails.
 */
export async function replaceTokens(db: Db, keys: Keyring, plaids: Plaids, before: Date, stop?: AbortSignal) {
  const result = { replaced: 0, busy: [] as string[], unreadable: [] as string[], dead: [] as string[], failed: [] as string[] };
  for await (const { id, user_id } of inBatches(db, 'SELECT id, user_id FROM connections_with_token_before($1, $2, 100)', before)) {
    if (stop?.aborted) break;
    const asOwner = (sql: string, args: unknown[] = []) => withUser(db, everywhere(user_id), (c) => c.query(sql, [id, ...args]));
    // The lease keeps fetches away, which would otherwise find their token dead halfway.
    const { rows: [row] } = await asOwner(
      `UPDATE connections SET lease_until = now() + interval '10 minutes'
        WHERE id = $1 AND (lease_until IS NULL OR lease_until < now()) RETURNING access_token_enc, environment`);
    if (!row) {
      if ((await asOwner('SELECT 1 FROM connections WHERE id = $1')).rowCount) result.busy.push(id);
      continue;
    }
    const release = () => asOwner('UPDATE connections SET lease_until = NULL WHERE id = $1');
    const old = openToken(keys, row.access_token_enc, id);
    if (old === undefined) {
      result.unreadable.push(id);
      await release();
      continue;
    }
    const plaid = plaids[row.environment as Environment];
    if (!plaid) {
      console.error(`replacing the token of connection ${id} failed: Plaid's ${row.environment} environment is not configured`);
      result.failed.push(id);
      await release();
      continue;
    }
    let token: string;
    try {
      token = (await plaid.itemAccessTokenInvalidate({ access_token: old })).data.new_access_token;
    } catch (err) {
      await release();
      const code = plaidErrorCode(err);
      if (accessWithdrawn(code)) continue; // the user ended access, so this token opens nothing
      console.error(`replacing the token of connection ${id} failed: ${describePlaidError(err)}`);
      (code === 'INVALID_ACCESS_TOKEN' ? result.dead : result.failed).push(id);
      continue;
    }
    const sealed = sealToken(keys, token, id);
    const { rowCount } = await insist(() => asOwner(
      'UPDATE connections SET access_token_enc = $2, token_replaced_at = now(), lease_until = NULL WHERE id = $1', [sealed]));
    if (rowCount) {
      result.replaced++;
      continue;
    }
    // Removed while Plaid was answering, with a token that had just stopped working:
    // end access with the new one, as nobody else has it.
    await plaid.itemRemove({ access_token: token }).catch((err) => {
      console.error(`connection ${id} was removed meanwhile, but its access at Plaid could not be ended: ${describePlaidError(err)}`);
      result.failed.push(id);
    });
  }
  return result;
}

/** Repeats a write that must not be lost, for about 45 seconds. */
async function insist<T>(write: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await write();
    } catch (err) {
      if (attempt === 10) throw err;
      console.error(`could not store a new token, trying again: ${describePlaidError(err)}`);
      await sleep(attempt * 1000);
    }
  }
}

/** An old key was removed too early, or the wrong one is set. Only those banks stop working, so the server still runs. */
export async function warnUnreadableTokens(db: Db, keys: Keyring): Promise<void> {
  const unreadable: string[] = [];
  for await (const { id, user_id } of sealedOtherwise(db, keys)) {
    const { rows: [row] } = await withUser(db, everywhere(user_id), (c) =>
      c.query('SELECT access_token_enc FROM connections WHERE id = $1', [id]));
    if (row && openToken(keys, row.access_token_enc, id) === undefined) unreadable.push(id);
  }
  if (!unreadable.length) return;
  console.error(`BANK TOKENS CANNOT BE OPENED: ${unreadable.length} connection(s) need a key that is not configured, `
    + 'and can be neither refreshed nor removed. Put the previous key back in TOKEN_ENCRYPTION_OLD_KEYS and run rotate-key. '
    + `Connections: ${unreadable.slice(0, 20).join(', ')}${unreadable.length > 20 ? ', …' : ''}`);
}
