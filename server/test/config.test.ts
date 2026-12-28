import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { loadConfig } from '../src/config.js';
import { CannotOpen, Keyring, open, seal } from '../src/crypto.js';

const dir = mkdtempSync(path.join(tmpdir(), 'budjit-config-'));
after(() => rmSync(dir, { recursive: true }));
const file = (content: string) => {
  const name = path.join(dir, randomBytes(6).toString('hex'));
  writeFileSync(name, content);
  return name;
};

const key = randomBytes(32).toString('base64');
const base = {
  DATABASE_URL: 'postgres://db', PUBLIC_URL: 'https://budjit.test/', KEYCLOAK_INTERNAL_URL: 'http://kc', KEYCLOAK_PUBLIC_URL: 'https://auth.test/',
  KEYCLOAK_REALM: 'r', KEYCLOAK_CLIENT_SECRET: 'kc-secret', TOKEN_ENCRYPTION_KEY: key,
};
const apollo = { APOLLO_LOGIN_URL: 'https://apollo.test/login', APOLLO_HANDOFF_URL: 'http://api/redeem', HANDOFF_SECRET: 'handoff' };
const setup = { APOLLO_MFA_SETUP_URL: 'https://apollo.test/client/profile?section=mfa' };

test('secrets can come from files instead of variables', () => {
  const { DATABASE_URL, KEYCLOAK_CLIENT_SECRET, TOKEN_ENCRYPTION_KEY, ...rest } = { ...base, ...apollo };
  const config = loadConfig({
    ...rest, HANDOFF_SECRET: '', PLAID_CLIENT_ID: 'id',
    DATABASE_URL_FILE: file(`${DATABASE_URL}\n`), KEYCLOAK_CLIENT_SECRET_FILE: file(KEYCLOAK_CLIENT_SECRET),
    TOKEN_ENCRYPTION_KEY_FILE: file(`${TOKEN_ENCRYPTION_KEY}\n`), PLAID_SECRET_FILE: file('plaid\r\n'), HANDOFF_SECRET_FILE: file(' spaced \n\n'),
  });
  assert.equal(config.databaseUrl, 'postgres://db');
  assert.equal(config.keycloak.clientSecret, 'kc-secret');
  assert.deepEqual(config.tokenKeys.header, new Keyring(Buffer.from(key, 'base64')).header);
  assert.equal(config.plaid?.secret, 'plaid');
  assert.equal(config.handoff?.secret, ' spaced \n', 'only one line ending is dropped');
});

test('a secret given twice, unreadable or empty stops the server without showing it', () => {
  const without = { ...base, KEYCLOAK_CLIENT_SECRET: undefined };
  assert.throws(() => loadConfig({ ...base, KEYCLOAK_CLIENT_SECRET_FILE: file('other') }), { message: 'set KEYCLOAK_CLIENT_SECRET or KEYCLOAK_CLIENT_SECRET_FILE, not both' });
  assert.throws(() => loadConfig({ ...without, KEYCLOAK_CLIENT_SECRET_FILE: path.join(dir, 'missing') }), { message: 'cannot read KEYCLOAK_CLIENT_SECRET_FILE: ENOENT' });
  for (const empty of ['', '\n']) {
    assert.throws(() => loadConfig({ ...without, KEYCLOAK_CLIENT_SECRET_FILE: file(empty) }), { message: 'KEYCLOAK_CLIENT_SECRET_FILE is empty' });
  }
  // An empty path means "not set", like every other setting here.
  assert.equal(loadConfig({ ...base, KEYCLOAK_CLIENT_SECRET_FILE: '' }).keycloak.clientSecret, 'kc-secret');
});

test('one key seals; older ones, if any, only open', () => {
  const [a, b] = [randomBytes(32).toString('base64'), randomBytes(32).toString('base64')];
  const keys = (env: object) => loadConfig({ ...base, ...env }).tokenKeys;
  const sealedBy = (k: string) => seal(new Keyring(Buffer.from(k, 'base64')), 'cookie', 'x', 'c');
  for (const env of [{ TOKEN_ENCRYPTION_OLD_KEYS: `${a}, ${b}` }, { TOKEN_ENCRYPTION_OLD_KEYS_FILE: file(`${a},${b}\n`) }]) {
    const ring = keys(env);
    for (const k of [key, a, b]) assert.equal(open(ring, 'cookie', sealedBy(k), 'c'), 'x');
    assert.deepEqual(seal(ring, 'cookie', 'x', 'c').subarray(0, 9), sealedBy(key).subarray(0, 9));
  }
  // The deploy mounts the file always, so an empty one means there are none.
  for (const env of [{}, { TOKEN_ENCRYPTION_OLD_KEYS: '' }, { TOKEN_ENCRYPTION_OLD_KEYS_FILE: file('\n') }, { TOKEN_ENCRYPTION_OLD_KEYS_FILE: file('') }]) {
    assert.throws(() => open(keys(env), 'cookie', sealedBy(a), 'c'), CannotOpen);
  }
});

test('a wrong key stops the server without showing it', () => {
  const other = randomBytes(32).toString('base64');
  const short = randomBytes(31).toString('base64');
  const refused = (env: object, message: RegExp) => assert.throws(() => loadConfig({ ...base, ...env }), (err: Error) => {
    assert.match(err.message, message);
    for (const secret of [key, other, short]) assert.ok(!err.message.includes(secret.slice(0, 10)));
    return true;
  });
  for (const bad of [short, `${other}${key}`, `${other} ${key}`, `!${other.slice(1)}`]) {
    refused({ TOKEN_ENCRYPTION_KEY: bad }, /^TOKEN_ENCRYPTION_KEY must be base64 of 32 bytes$/);
    refused({ TOKEN_ENCRYPTION_OLD_KEYS: bad }, /^each of TOKEN_ENCRYPTION_OLD_KEYS must be base64 of 32 bytes$/);
  }
  refused({ TOKEN_ENCRYPTION_OLD_KEYS: key }, /same encryption key is given twice/);
  refused({ TOKEN_ENCRYPTION_OLD_KEYS: `${other},${other}` }, /same encryption key is given twice/);
});

test('production does not start without the Apollo sign-in', () => {
  assert.throws(() => loadConfig({ ...base, NODE_ENV: 'production' }), /production needs APOLLO_LOGIN_URL/);
  assert.throws(() => loadConfig({ ...base, ...apollo, HANDOFF_SECRET: '', NODE_ENV: 'production' }), /set all of/);
  assert.equal(loadConfig({ ...base, ...apollo, NODE_ENV: 'production' }).handoff?.sessionSeconds, 3600);
  assert.equal(loadConfig(base).handoff, undefined);
});

test('MFA_REQUIRED is off by default, strict about its value, and needs somewhere to do it', () => {
  const required = (env: object) => loadConfig({ ...base, ...apollo, ...setup, ...env }).mfaRequired;
  assert.equal(required({}), false);
  assert.equal(required({ MFA_REQUIRED: 'false' }), false);
  assert.equal(required({ MFA_REQUIRED: 'true' }), true);
  for (const bad of ['TRUE', 'yes', '1', ' true']) assert.throws(() => required({ MFA_REQUIRED: bad }), /MFA_REQUIRED must be true or false/);
  assert.throws(() => loadConfig({ ...base, ...setup, MFA_REQUIRED: 'true' }), /MFA_REQUIRED needs/);
  assert.throws(() => loadConfig({ ...base, ...apollo, MFA_REQUIRED: 'true' }), /MFA_REQUIRED needs/);
  assert.throws(() => required({ APOLLO_MFA_SETUP_URL: 'javascript:alert(1)' }), /must be an http\(s\) URL/);
});
