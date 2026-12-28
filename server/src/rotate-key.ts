// node dist/rotate-key.js [--new-tokens TIME]
// Seals the stored bank tokens again with TOKEN_ENCRYPTION_KEY, so that the keys in
// TOKEN_ENCRYPTION_OLD_KEYS can be removed. Safe while the server runs, and to repeat.
// --new-tokens also has Plaid replace every token issued before TIME (UTC, such as
// 2026-01-31T18:00Z), for when the tokens themselves may have leaked.
// Exits with 1 while anything is left to do.
import { parseArgs } from 'node:util';
import { loadConfig } from './config.js';
import { createPool } from './db.js';
import { createPlaid } from './plaid/client.js';
import { replaceTokens, resealTokens } from './plaid/rotation.js';

let before: Date | undefined;
try {
  const { values } = parseArgs({ options: { 'new-tokens': { type: 'string' } } });
  const time = values['new-tokens'];
  if (time !== undefined) {
    before = new Date(time);
    // A future time would replace the new tokens as well, each time this is run.
    if (!/^\d{4}-\d\d-\d\dT[\d:]+Z$/.test(time) || !(before.getTime() <= Date.now())) throw new Error('unusable time');
  }
} catch {
  console.error('usage: rotate-key [--new-tokens TIME]   (TIME: a past moment in UTC, such as 2026-01-31T18:00Z)');
  process.exit(2);
}
const config = loadConfig();
if (before && !config.plaid) {
  console.error('--new-tokens needs the Plaid settings');
  process.exit(2);
}

// Finish the connection at hand: stopping between Plaid's answer and the write would lose a token.
const stop = new AbortController();
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.on(signal, () => stop.abort());

const db = createPool(config.databaseUrl);
const list = (what: string, ids: string[]) => {
  if (ids.length) console.log(`${ids.length} ${what}: ${ids.join(', ')}`);
  return ids.length;
};
let open = 0;
if (before) {
  const r = await replaceTokens(db, config.tokenKeys, createPlaid(config.plaid!), before, stop.signal);
  console.log(`${r.replaced} token(s) replaced at Plaid`);
  open += list('being fetched right now; run this again', r.busy)
    + list('could not be replaced; run this again', r.failed)
    + list('no longer accepted by Plaid; the user must remove the bank and link it again', r.dead)
    + list('not replaced, as no configured key opens them', r.unreadable);
}
const { resealed, unreadable, left } = await resealTokens(db, config.tokenKeys, stop.signal);
await db.end();
console.log(`${resealed} token(s) sealed again with the current key`);
list('cannot be opened with any configured key', unreadable);
console.log(left
  ? `${left} token(s) are still not sealed with the current key. KEEP THE OLD KEYS${left > unreadable.length ? ' and run this again' : ''}.`
  : 'Every bank token is sealed with the current key. The old keys can be removed from the settings.');
if (stop.signal.aborted) console.log('Stopped early; run this again.');
process.exitCode = left || open || stop.signal.aborted ? 1 : 0;
