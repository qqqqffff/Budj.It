import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { createApp, type AppDeps } from '../src/app.js';

test('publishes the iOS app association without a session', async () => {
  const config = { publicUrl: 'https://budjit.test', audiences: [], keycloak: {} };
  const server = createApp({ config, db: {}, keys: {}, keycloak: {} } as unknown as AppDeps).listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  try {
    const res = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/.well-known/apple-app-site-association`);
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type') ?? '', /^application\/json/);
    const [detail] = ((await res.json()) as any).applinks.details;
    assert.deepEqual(detail, { appIDs: ['2R46Z987AY.apollorowe.Budj-It'], components: [{ '/': '/plaid-oauth' }] });
  } finally {
    server.close();
  }
});
