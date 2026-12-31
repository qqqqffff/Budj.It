import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

// nginx serves the iOS app association itself; the app has no route for it.
test('nginx publishes the iOS app association', () => {
  const conf = readFileSync(new URL('../../deploy/nginx.conf', import.meta.url), 'utf8');
  const block = /location = \/\.well-known\/apple-app-site-association \{([^']*)return 200 '([^']*)';\s*\}/.exec(conf);
  assert.ok(block, 'location block is missing from deploy/nginx.conf');
  const [, directives, body] = block;
  assert.match(directives!, /default_type application\/json;/);
  // Apple's servers must get the file from anywhere.
  assert.doesNotMatch(directives!, /geo_block/);
  assert.deepEqual(JSON.parse(body!), {
    applinks: { details: [{ appIDs: ['2R46Z987AY.apollorowe.Budj-It'], components: [{ '/': '/plaid-oauth' }] }] },
  });
});
