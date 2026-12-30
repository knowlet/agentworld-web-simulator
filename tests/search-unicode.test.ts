import { test } from 'bun:test';
import assert from 'node:assert/strict';
import { loadConfig } from '../src/config';
import { Providers } from '../src/providers';
import { createApp, listen } from '../src/server';
import { key, Store } from '../src/store';
import { World } from '../src/world';
import { LocalStore } from '../ui/local-store';
import type { WorldStore } from '../src/storage';

const malformed = ['\uD800', '\uDBFF', '\uDC00', '\uDFFF', '前\uD800後', '😀\uDC00', '\uD800\uD800', '\uDC00\uD800'];
class CountingStore extends Store {
  reads = 0;
  override get<T>(kind: string, itemKey: string): T | undefined {
    if (kind === 'search') this.reads++;
    return super.get<T>(kind, itemKey);
  }
}
function setup() {
  const cfg = loadConfig({ APP_MODE: 'mock', WORLD_DB: ':memory:' });
  const store = new CountingStore(':memory:', 'unicode-test');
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
      assert.equal(store.reads, 0);
      const valid = validForm(malformedQuery);
      assert.equal(key(valid), key(malformedQuery)); // UTF-8 normalization is not a distinct key
      const accepted = await post(valid);
      assert.equal(accepted.status, 200);
      const body = await accepted.json();
      assert.equal(body.data.query, valid);
      assert.equal(body.cached, false);
      const readsBefore = store.reads;
      const repeated = await post(malformedQuery); // must not return a cached valid result
      assert.equal(repeated.status, 400);
      assert.deepEqual(await repeated.json(), { error: 'Search must contain valid Unicode characters' });
      assert.equal(store.stats().search, 1);
      assert.equal(store.reads, readsBefore);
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
    assert.equal(store.reads, 0);
    const normal = await post('A\uFFFDB');
    const readsBefore = store.reads;
    const after = await post('A\uD800B');
    const other = await post('A\uDC00B');
    assert.deepEqual([before.status, normal.status, after.status, other.status], [400, 200, 400, 400]);
    assert.equal((await normal.json()).data.query, 'A\uFFFDB');
    for (const response of [before, after, other]) {
      assert.deepEqual(await response.json(), {error: 'Search must contain valid Unicode characters'});
    }
    assert.equal(store.stats().search, 1);
    assert.equal(store.reads, readsBefore);
  } finally { await server.stop(); store.close(); }
});

for (const storage of ['sqlite', 'browser-memory'] as const) {
  test(`legacy colliding UTF-16 artifact remains immutable and correct query is cached: ${storage}`, async () => {
    const { world: seedWorld, store: seedStore, providers } = setup();
    const store: WorldStore = storage === 'sqlite'
      ? new Store(':memory:', 'legacy-unicode') : new LocalStore('legacy-unicode', null, null);
    const query = 'A\uFFFDB';
    const legacyQuery = 'A\uD800B';
    try {
      await seedWorld.search(query);
      const genuine = seedStore.get<{ document: { query: string; related: string[] } }>('search', key(query));
      assert.ok(genuine);
      const historic = { ...genuine, document: { ...genuine.document, query: legacyQuery, related: ['wrong observation'] } };
      store.put('search', key(legacyQuery), historic);
      const first = new World(store, providers);
      const results = await Promise.all(Array.from({length: 5}, () => first.search(query)));
      assert.ok(results.every(result => result.data.query === query));
      assert.ok(results.every(result => !result.data.related.includes('wrong observation')));
      assert.equal(results.filter(result => !result.cached).length, 1);
      assert.deepEqual(store.get('search', key(legacyQuery)), historic);
      assert.equal(store.stats().search, 2);
      const reopened = new World(store, providers);
      const repeated = await reopened.search(query);
      assert.equal(repeated.cached, true);
      assert.deepEqual(repeated.data, results[0].data);
      await assert.rejects(reopened.search(legacyQuery), /valid Unicode/);
      assert.equal(providers.calls.length, 0);
    } finally { seedStore.close(); store.close(); }
  });
}
