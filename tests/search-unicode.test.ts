import { test } from 'bun:test';
import assert from 'node:assert/strict';
import { loadConfig } from '../src/config';
import { Providers } from '../src/providers';
import { createApp, listen } from '../src/server';
import { key, Store } from '../src/store';
import { World } from '../src/world';

const malformed = ['\uD800', '\uDBFF', '\uDC00', '\uDFFF', '前\uD800後', '😀\uDC00', '\uD800\uD800', '\uDC00\uD800'];
function setup() {
  const cfg = loadConfig({ APP_MODE: 'mock', WORLD_DB: ':memory:' });
  const store = new Store(':memory:', 'unicode-test');
  const providers = new Providers(cfg, async () => { throw new Error('Network forbidden'); });
  const world = new World(store, providers);
  const app = createApp(world);
  const post = (query: string) => app(new Request('http://127.0.0.1/api/search', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ query }),
  }));
  return { world, store, providers, post };
}
function validForm(query: string): string {
  return new TextDecoder().decode(new TextEncoder().encode(query));
}
for (const malformedQuery of malformed) {
  test(`invalid Unicode query rejects before observation: ${JSON.stringify(malformedQuery)}`, async () => {
    const { world, store, providers, post } = setup();
    try {
      const rejected = await post(malformedQuery);
      assert.equal(rejected.status, 400);
      assert.deepEqual(await rejected.json(), { error: 'Search must contain valid Unicode characters' });
      assert.equal(store.stats().search ?? 0, 0);
      await assert.rejects(world.search(malformedQuery), /valid Unicode/);
      const valid = validForm(malformedQuery);
      assert.equal(key(valid), key(malformedQuery)); // UTF-8 normalization is not a distinct key
      const accepted = await post(valid);
      assert.equal(accepted.status, 200);
      const body = await accepted.json();
      assert.equal(body.data.query, valid);
      assert.equal(body.cached, false);
      const repeated = await post(malformedQuery); // must not return a cached valid result
      assert.equal(repeated.status, 400);
      assert.deepEqual(await repeated.json(), { error: 'Search must contain valid Unicode characters' });
      assert.equal(store.stats().search, 1);
      assert.equal((await (await post(valid)).json()).cached, true);
      assert.equal(providers.calls.length, 0);
    } finally { store.close(); }
  });
}

test('valid multilingual and replacement characters retain the original query and cache behavior', async () => {
  const { world, store, post } = setup();
  try {
    for (const query of ['臺灣 😀', '\uFFFD', '𐀀', '👩‍👧‍👦', 'e\u0301', '查'.repeat(500), '😀'.repeat(250)]) {
      const first = await post(query);
      assert.equal(first.status, 200);
      const body = await first.json();
      assert.equal(body.data.query, query);
      assert.equal(body.cached, false);
      assert.equal((await world.search(query)).cached, true);
      assert.deepEqual((await world.search(query)).data, body.data);
    }
    assert.equal(store.stats().search, 7);
  } finally { store.close(); }
});

test('loopback HTTP rejects malformed JSON-escaped text before and after a normal result', async () => {
  const { world, store } = setup();
  const server = listen(createApp(world), 0);
  const post = (query: string) => fetch(server.base + '/api/search', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({query}),
  });
  try {
    const before = await post('A\uD800B');
    const normal = await post('A\uFFFDB');
    const after = await post('A\uD800B');
    const other = await post('A\uDC00B');
    assert.deepEqual([before.status, normal.status, after.status, other.status], [400, 200, 400, 400]);
    assert.equal((await normal.json()).data.query, 'A\uFFFDB');
    for (const response of [before, after, other]) {
      assert.deepEqual(await response.json(), {error: 'Search must contain valid Unicode characters'});
    }
    assert.equal(store.stats().search, 1);
  } finally { await server.stop(); store.close(); }
});
