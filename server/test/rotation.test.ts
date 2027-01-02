import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createCipheriv, randomBytes, randomUUID } from 'node:crypto';
import { after, before, beforeEach, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { CannotOpen, Keyring, open, type Purpose, seal, sha256 } from '../src/crypto.js';
import { replaceTokens, resealTokens, warnUnreadableTokens } from '../src/plaid/rotation.js';
import { tokenContext } from '../src/plaid/refresh.js';
import { fakePlaid } from './fake-plaid.js';
import { ADMIN_URL, ALICE, BOB, type Harness, ORIGIN, skip, startHarness } from './harness.js';

/** As the server sealed everything before key IDs. */
function sealV1(key: Buffer, plaintext: string, context: string): Buffer {
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, nonce);
  cipher.setAAD(Buffer.from(context));
  const body = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  return Buffer.concat([Buffer.from([1]), nonce, cipher.getAuthTag(), body]);
}

describe('sealed values', () => {
  const [a, b] = [randomBytes(32), randomBytes(32)];

  test('old values open with the current or an older key, new ones carry the current key\'s ID', () => {
    const ring = new Keyring(b, [a]);
    for (const sealed of [sealV1(a, 'secret', 'c'), sealV1(b, 'secret', 'c'), seal(new Keyring(a), 'cookie', 'secret', 'c'), seal(ring, 'cookie', 'secret', 'c')]) {
      assert.equal(open(ring, 'cookie', sealed, 'c'), 'secret');
    }
    const sealed = seal(ring, 'cookie', 'secret', 'c');
    assert.deepEqual(sealed.subarray(0, 9), ring.header);
    assert.equal(open(new Keyring(b), 'cookie', sealed, 'c'), 'secret', 'without the old key');
    assert.notDeepEqual(new Keyring(a).header, ring.header);
    assert.ok(!b.includes(ring.header.subarray(1)), 'the ID is not a piece of the key');
  });

  test('each purpose has its own key', () => {
    const ring = new Keyring(a);
    const purposes: Purpose[] = ['bank-token', 'session-token', 'cookie'];
    const id = ring.header.subarray(1);
    assert.equal(new Set([a, ...purposes.map((p) => ring.key(id, p)!)].map((k) => k.toString('hex'))).size, 4);
    for (const from of purposes) {
      for (const to of purposes) {
        const attempt = () => open(ring, to, seal(ring, from, 'x', 'same context'), 'same context');
        if (from === to) assert.equal(attempt(), 'x');
        else assert.throws(attempt, CannotOpen);
      }
    }
  });

  test('a change to any byte, or another context, is refused', () => {
    const ring = new Keyring(b, [a]);
    for (const sealed of [seal(ring, 'cookie', 'x', 'c'), sealV1(b, 'x', 'c')]) {
      for (let i = 0; i < sealed.length; i++) {
        const altered = Buffer.from(sealed);
        altered[i]! ^= 1;
        assert.throws(() => open(ring, 'cookie', altered, 'c'), CannotOpen, `byte ${i}`);
      }
      for (const length of [0, 1, 5, 9, 20, sealed.length - 1]) assert.throws(() => open(ring, 'cookie', sealed.subarray(0, length), 'c'), CannotOpen);
      assert.throws(() => open(ring, 'cookie', sealed, 'other'), CannotOpen);
    }
    // Passing a value off as another configured key's: the ID exists, but does not fit.
    const swapped = seal(ring, 'cookie', 'x', 'c');
    new Keyring(a).header.copy(swapped);
    assert.throws(() => open(ring, 'cookie', swapped, 'c'), CannotOpen);
  });

  test('the header is authenticated, not only used to find the key', () => {
    const ring = new Keyring(a);
    const nonce = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', ring.key(ring.header.subarray(1), 'cookie')!, nonce);
    cipher.setAAD(Buffer.from('c'));
    const body = Buffer.concat([cipher.update('x'), cipher.final()]);
    assert.throws(() => open(ring, 'cookie', Buffer.concat([ring.header, nonce, cipher.getAuthTag(), body]), 'c'), CannotOpen);
  });

  test('a missing key is named by its ID only', () => {
    const sealed = seal(new Keyring(a), 'bank-token', 'access-secret', 'connection:1');
    assert.throws(() => open(new Keyring(b), 'bank-token', sealed, 'connection:1'), {
      message: `sealed with a key that is not configured (key ID ${new Keyring(a).header.subarray(1).toString('hex')})`,
    });
  });
});

describe('rotating the key', { skip }, () => {
  let h: Harness;
  let fake: ReturnType<typeof fakePlaid>;
  const [oldKey, newKey] = [randomBytes(32), randomBytes(32)];
  const oldRing = new Keyring(oldKey);
  const both = new Keyring(newKey, [oldKey]);
  const newRing = new Keyring(newKey);

  /** A linked bank whose token is `token-<n>`; IDs ascend with n. */
  const connection = (n: number) => `44444444-4444-4444-8444-${String(n).padStart(12, '0')}`;
  async function link(n: number, how: 'v1' | Keyring, user = n % 2 ? ALICE : BOB) {
    const id = connection(n);
    const sealed = how === 'v1' ? sealV1(oldKey, `token-${n}`, tokenContext(id)) : seal(how, 'bank-token', `token-${n}`, tokenContext(id));
    await h.admin.query(
      `INSERT INTO connections (id, user_id, plaid_item_id, institution_name, access_token_enc, created_at)
       VALUES ($1, $2, $3, 'Bank', $4, now() - interval '1 day')`, [id, user, randomUUID(), sealed]);
    return id;
  }
  const sealedOf = async (id: string): Promise<Buffer> =>
    (await h.admin.query('SELECT access_token_enc FROM connections WHERE id = $1', [id])).rows[0]?.access_token_enc;
  const tokenOf = async (id: string, ring = newRing) => open(ring, 'bank-token', await sealedOf(id), tokenContext(id));
  const leases = async () => (await h.admin.query('SELECT 1 FROM connections WHERE lease_until IS NOT NULL')).rowCount;
  const count = async () => (await h.admin.query('SELECT 1 FROM connections')).rowCount;
  const now = () => new Date();

  /** The database, with something happening just before each token is written. */
  const interrupted = (before: (n: number) => Promise<void>) => {
    let n = 0;
    return new Proxy(h.db, { get: (pool, name) => {
      if (name !== 'connect') return typeof (pool as any)[name] === 'function' ? (pool as any)[name].bind(pool) : (pool as any)[name];
      return async () => {
        const client = await pool.connect();
        return new Proxy(client, { get: (c, key) => {
          const value = (c as any)[key];
          if (key !== 'query') return typeof value === 'function' ? value.bind(c) : value;
          return async (sql: string, args: unknown[]) => {
            if (sql.includes('SET access_token_enc')) await before(++n);
            return c.query(sql, args);
          };
        } });
      };
    } });
  };

  before(async () => {
    fake = fakePlaid();
    h = await startHarness(new Proxy({} as any, { get: (_t, name) => (fake.plaid as any)[name] }));
  });
  beforeEach(async () => {
    fake = fakePlaid();
    h.config.tokenKeys = both;
    await h.admin.query('TRUNCATE budgets, goals, connections, sessions, terms_acceptances, visits, security_events CASCADE');
  });
  after(() => h.stop());

  test('every token moves to the current key, in more than one batch, and the old key can go', async () => {
    for (let n = 0; n < 230; n++) await link(n, n % 3 ? oldRing : 'v1');
    const own = await link(900, both);
    const untouched = await sealedOf(own);
    assert.deepEqual(await resealTokens(h.db, both), { resealed: 230, unreadable: [], left: 0 });
    for (const n of [0, 1, 99, 100, 101, 229]) assert.equal(await tokenOf(connection(n)), `token-${n}`);
    assert.deepEqual(await sealedOf(own), untouched);
    assert.deepEqual(await resealTokens(h.db, newRing), { resealed: 0, unreadable: [], left: 0 });

    // The app works with the new key alone.
    h.config.tokenKeys = newRing;
    assert.equal((await h.call(ALICE, 'DELETE', `/connections/${connection(1)}`)).status, 204);
    assert.deepEqual(fake.calls.itemRemove, [{ access_token: 'token-1' }]);
  });

  test('version 1 values move to version 2 even without a new key', async () => {
    const id = await link(1, 'v1');
    assert.equal((await resealTokens(h.db, oldRing)).left, 0);
    assert.equal((await sealedOf(id))[0], 2);
    assert.equal(await tokenOf(id, oldRing), 'token-1');
  });

  test('an interrupted run keeps what it did, and the next one finishes', async () => {
    for (let n = 0; n < 5; n++) await link(n, 'v1');
    const dying = interrupted(async (n) => { if (n === 3) throw new Error('connection lost'); });
    await assert.rejects(resealTokens(dying, both), /connection lost/);
    const done = await Promise.all([0, 1, 2, 3, 4].map(async (n) => (await sealedOf(connection(n)))[0]));
    assert.deepEqual(done, [2, 2, 1, 1, 1]);
    for (let n = 0; n < 5; n++) assert.equal(await tokenOf(connection(n), both), `token-${n}`, 'all readable in between');
    assert.deepEqual(await resealTokens(h.db, both), { resealed: 3, unreadable: [], left: 0 });

    await link(6, oldRing);
    const stopped = await resealTokens(h.db, both, AbortSignal.abort());
    assert.deepEqual(stopped, { resealed: 0, unreadable: [], left: 1 }, 'stopping early is not reported as done');
  });

  test('a bank removed or changed at the same moment is left as the other one made it', async () => {
    const [removed, changed, other] = [await link(1, 'v1'), await link(2, 'v1'), await link(3, 'v1')];
    const newer = seal(both, 'bank-token', 'newer', tokenContext(changed));
    const db = interrupted(async (n) => {
      if (n === 1) await h.admin.query('DELETE FROM connections WHERE id = $1', [removed]);
      if (n === 2) await h.admin.query('UPDATE connections SET access_token_enc = $2 WHERE id = $1', [changed, newer]);
    });
    assert.deepEqual(await resealTokens(db, both), { resealed: 1, unreadable: [], left: 0 });
    assert.equal(await count(), 2);
    assert.deepEqual(await sealedOf(changed), newer);
    assert.equal(await tokenOf(other), 'token-3');
  });

  test('values that no key opens are listed by ID and do not stop the rest', async () => {
    const lost = await link(1, new Keyring(randomBytes(32)));
    const damaged = await link(2, 'v1');
    await h.admin.query("UPDATE connections SET access_token_enc = '\\x01' WHERE id = $1", [damaged]);
    const fine = await link(3, 'v1');
    const before = await sealedOf(lost);
    assert.deepEqual(await resealTokens(h.db, both), { resealed: 1, unreadable: [lost, damaged], left: 2 });
    assert.deepEqual(await sealedOf(lost), before);
    assert.equal(await tokenOf(fine), 'token-3');
  });

  test('removing the old key too early is reported at start, and only those banks stop', async (t) => {
    const stale = await link(1, oldRing);
    const fine = await link(3, both);
    const errors = t.mock.method(console, 'error', () => {});
    await warnUnreadableTokens(h.db, both);
    assert.equal(errors.mock.callCount(), 0, 'sealed with an old key that is still there');
    await warnUnreadableTokens(h.db, newRing);
    assert.equal(errors.mock.callCount(), 1);
    const line = String(errors.mock.calls[0]!.arguments[0]);
    assert.match(line, /BANK TOKENS CANNOT BE OPENED: 1 connection/);
    assert.ok(line.includes(stale) && !line.includes(fine) && !line.includes(ALICE) && !line.includes('token-1'));

    h.config.tokenKeys = newRing;
    assert.equal((await h.call(ALICE, 'GET', '/overview')).status, 200);
    assert.equal((await h.call(ALICE, 'DELETE', `/connections/${stale}`)).status, 424);
    assert.ok(await sealedOf(stale), 'kept, so that the key can be put back');
    assert.equal((await h.call(ALICE, 'DELETE', `/connections/${fine}`)).status, 204);
  });

  test('a session sealed with a removed key ends at its next renewal instead of failing', async () => {
    const token = 'cookie-value';
    const insert = async (ring: Keyring) => {
      const refresh = randomUUID();
      h.live.add(refresh);
      await h.admin.query(
        `INSERT INTO sessions (token_hash, user_id, username, roles, refresh_token_enc, access_expires_at, expires_at)
         VALUES ($1, $2, 'alice', '{admin}', $3, now(), now() + interval '1 day')`,
        [sha256(token), ALICE, seal(ring, 'session-token', refresh, `session:${sha256(token).toString('hex')}`)]);
    };
    const me = async () => (await fetch(`${h.url}/auth/me`, { headers: { cookie: `__Host-budjit=${token}` } })).status;
    await insert(oldRing);
    assert.equal(await me(), 200, 'while the old key is configured');
    const { rows: [renewed] } = await h.admin.query('SELECT refresh_token_enc FROM sessions');
    assert.deepEqual(renewed.refresh_token_enc.subarray(0, 9), both.header, 'and it moves to the new key by itself');

    await h.admin.query('DELETE FROM sessions');
    await insert(oldRing);
    h.config.tokenKeys = newRing;
    assert.equal(await me(), 401);
    assert.equal((await h.admin.query('SELECT 1 FROM sessions')).rowCount, 0);
  });

  test('the cross-user functions give ids and owners only, and only to the API', async () => {
    const id = await link(1, 'v1');
    const { rows } = await h.db.query('SELECT * FROM connections_sealed_otherwise($1, NULL, 10)', [both.header]);
    assert.deepEqual(rows, [{ id, user_id: ALICE }]);
    assert.deepEqual((await h.db.query('SELECT * FROM connections_with_token_before(now(), NULL, 10)')).rows, [{ id, user_id: ALICE }]);
    assert.equal((await h.db.query('SELECT * FROM connections')).rowCount, 0);
    const { rows: open } = await h.admin.query(
      `SELECT proname FROM pg_proc, aclexplode(proacl) a WHERE proname LIKE 'connections\\_%' AND a.grantee = 0`);
    assert.deepEqual(open, []);
  });

  describe('replacing the tokens at Plaid', () => {
    test('stores the new tokens under the current key, and repeating it with the same time does nothing more', async () => {
      const ids = [await link(1, 'v1'), await link(2, oldRing), await link(3, both)];
      const leaked = now();
      assert.deepEqual(await replaceTokens(h.db, both, { sandbox: fake.plaid }, leaked), { replaced: 3, busy: [], unreadable: [], dead: [], failed: [] });
      assert.deepEqual(await Promise.all(ids.map((id) => tokenOf(id))), ['access-new-1', 'access-new-2', 'access-new-3']);
      assert.equal(await leases(), 0);
      assert.equal((await replaceTokens(h.db, both, { sandbox: fake.plaid }, leaked)).replaced, 0);
      assert.equal(fake.calls.invalidate!.length, 3);
    });

    test('keeps out of the way of a fetch, and holds the lease against one', async () => {
      const [busy, free] = [await link(1, 'v1'), await link(3, 'v1')];
      await h.admin.query("UPDATE connections SET lease_until = now() + interval '5 minutes' WHERE id = $1", [busy]);
      await h.admin.query('UPDATE connections SET fetch_at = now()');
      let claimed: unknown[] | undefined;
      let refreshed: number | undefined;
      fake.state.before = async (name) => {
        if (name !== 'invalidate') return;
        claimed = (await h.db.query("SELECT * FROM claim_queued_connection(interval '1 minute', 'sandbox')")).rows;
        refreshed = (await h.call(ALICE, 'POST', `/connections/${free}/refresh`)).status;
      };
      const result = await replaceTokens(h.db, both, { sandbox: fake.plaid }, now());
      assert.deepEqual([result.replaced, result.busy], [1, [busy]]);
      assert.deepEqual(claimed, []);
      assert.equal(refreshed, 409);
      assert.equal(fake.calls.accountsGet, undefined);
      assert.equal(await tokenOf(busy, both), 'token-1');
    });

    test('failures leave the bank as it was; dead and withdrawn tokens are told apart', async (t) => {
      const [failing, dead, withdrawn, lost, fine] = [
        await link(1, 'v1'), await link(2, 'v1'), await link(3, 'v1'), await link(4, new Keyring(randomBytes(32))), await link(5, 'v1')];
      const errors = t.mock.method(console, 'error', () => {});
      fake.state.dead.add('token-2');
      fake.state.before = (name, req) => {
        fake.state.failing.invalidate = { 'token-1': 'INTERNAL_SERVER_ERROR', 'token-3': 'ITEM_NOT_FOUND' }[req.access_token as string];
      };
      const result = await replaceTokens(h.db, both, { sandbox: fake.plaid }, now());
      assert.deepEqual(result, { replaced: 1, busy: [], unreadable: [lost], dead: [dead], failed: [failing] });
      assert.equal(await leases(), 0);
      assert.equal(await tokenOf(failing, both), 'token-1');
      assert.equal(await tokenOf(withdrawn, both), 'token-3');
      assert.equal(await tokenOf(fine), 'access-new-1');
      assert.ok(!JSON.stringify(errors.mock.calls.map((c) => c.arguments)).includes('token-1'));
    });

    test('a new token survives a database that fails right after Plaid answered', async (t) => {
      const id = await link(1, 'v1');
      t.mock.method(console, 'error', () => {});
      const db = interrupted(async (n) => { if (n === 1) throw new Error('connection lost'); });
      assert.equal((await replaceTokens(db, both, { sandbox: fake.plaid }, now())).replaced, 1);
      assert.equal(await tokenOf(id), 'access-new-1');
    });

    test('a reseal at the same moment cannot bring the old token back', async () => {
      const id = await link(1, 'v1');
      const db = interrupted(async (n) => { if (n === 1) await replaceTokens(h.db, both, { sandbox: fake.plaid }, now()); });
      assert.deepEqual(await resealTokens(db, both), { resealed: 0, unreadable: [], left: 0 });
      assert.equal(await tokenOf(id), 'access-new-1');
    });

    test('removing a bank meanwhile ends its access, whichever comes first', async () => {
      // Removed while Plaid is answering: the row goes, and the new token must not outlive it.
      const first = await link(1, 'v1');
      let removal: number | undefined;
      const plaid = { ...fake.plaid, itemAccessTokenInvalidate: async (req: any) => {
        const answer = await fake.plaid.itemAccessTokenInvalidate(req);
        removal = (await h.call(ALICE, 'DELETE', `/connections/${first}`)).status;
        return answer;
      } } as typeof fake.plaid;
      assert.deepEqual(await replaceTokens(h.db, both, { sandbox: plaid }, now()), { replaced: 0, busy: [], unreadable: [], dead: [], failed: [] });
      assert.equal(removal, 204);
      assert.equal(await count(), 0);
      assert.equal(fake.calls.itemRemove!.at(-1).access_token, 'access-new-1');

      // Replaced while the removal is on its way to Plaid with the old token.
      const second = await link(3, 'v1');
      let replaced = false;
      fake.state.before = async (name) => {
        if (name !== 'itemRemove' || replaced) return;
        replaced = true;
        await replaceTokens(h.db, both, { sandbox: fake.plaid }, now());
      };
      assert.equal((await h.call(ALICE, 'DELETE', `/connections/${second}`)).status, 204);
      assert.equal(await count(), 0);
      assert.deepEqual(fake.calls.itemRemove!.slice(-2).map((r) => r.access_token), ['token-3', 'access-new-2']);
      assert.equal((await h.events()).filter((e) => e.event === 'bank_removed').length, 2);
      assert.equal((await h.call(ALICE, 'DELETE', `/connections/${second}`)).status, 404);
    });
  });

  test('the command: its answer and exit code say whether the old key can be removed', async () => {
    const run = (env: object, ...args: string[]) => new Promise<{ code: number; out: string }>((resolve) => {
      const url = new URL(ADMIN_URL!);
      url.username = 'budjit_api';
      url.password = 'test';
      execFile(process.execPath, ['--import', 'tsx', fileURLToPath(new URL('../src/rotate-key.ts', import.meta.url)), ...args], {
        env: {
          PATH: process.env.PATH, DATABASE_URL: url.toString(), PUBLIC_URL: ORIGIN,
          KEYCLOAK_INTERNAL_URL: 'http://127.0.0.1:9', KEYCLOAK_PUBLIC_URL: 'https://auth.test', KEYCLOAK_REALM: 'test',
          KEYCLOAK_CLIENT_SECRET: 'x', TOKEN_ENCRYPTION_KEY: newKey.toString('base64'), ...env,
        },
      }, (err, stdout, stderr) => resolve({ code: Number(err?.code ?? 0), out: stdout + stderr }));
    });
    const id = await link(1, 'v1');
    const early = await run({});
    assert.equal(early.code, 1);
    assert.match(early.out, /KEEP THE OLD KEYS/);
    assert.ok(early.out.includes(id) && !early.out.includes('token-1'));

    const old = { TOKEN_ENCRYPTION_OLD_KEYS: oldKey.toString('base64') };
    const done = await run(old);
    assert.equal(done.code, 0, done.out);
    assert.match(done.out, /1 token\(s\) sealed again[^]*old keys can be removed/);
    assert.equal((await run({})).code, 0);

    for (const args of [['--new-tokens'], ['--new-tokens', 'yesterday'], ['--new-tokens', '2999-01-01T00:00Z'], ['--other']]) {
      const { code, out } = await run(old, ...args);
      assert.equal(code, 2);
      assert.match(out, /^usage/);
    }
    assert.match((await run(old, '--new-tokens', '2026-01-31T18:00Z')).out, /needs the Plaid settings/);
  });
});
