import { test } from 'bun:test';
import assert from 'node:assert/strict';
import { ProviderError, Providers } from '../src/providers';
import { loadConfig } from '../src/config';

const limit = 2_000_000;
const payload = { answers: { decision: {
  type: 'choice', choice: 'yes', confidence: 1, probabilities: { yes: 1 },
} }, padding: '' };
const questions = { decision: { type: 'choice' as const, instructions: 'Choose', criteria: { yes: 'yes' } } };
function bytes(length: number) {
  const empty = JSON.stringify(payload);
  return new TextEncoder().encode(JSON.stringify({ ...payload, padding: 'x'.repeat(length - empty.length) }));
}
function provider(response: Response) {
  return new Providers({ ...loadConfig({ APP_MODE: 'mock' }), mode: 'live' }, async () => response);
}

for (const header of [undefined, '1']) {
  test(`System One rejects oversized streamed JSON with content-length ${header}`, async () => {
    const data = bytes(limit + 100_000);
    let offset = 0;
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (offset === data.length) { controller.close(); return; }
        const end = Math.min(offset + 65536, data.length);
        controller.enqueue(data.slice(offset, end)); offset = end;
      },
      cancel() { cancelled = true; },
    });
    const p = provider(new Response(stream, { headers: header ? { 'Content-Length': header } : {} }));
    await assert.rejects(p.choices({}, questions), /response too large/);
    assert.equal(cancelled, true);
    assert.equal(p.calls.length, 0);
  });
}

test('System One accepts a valid response exactly at the byte limit', async () => {
  const p = provider(new Response(bytes(limit)));
  const result = await p.choices({}, questions);
  assert.equal(result.decision?.choice, 'yes');
});

test('System One counts UTF-8 bytes rather than characters', async () => {
  const p = provider(Response.json({ ...payload, padding: '界'.repeat(700_000) }));
  await assert.rejects(p.choices({}, questions), /response too large/);
  assert.equal(p.calls.length, 0);
});

test('System One keeps malformed JSON and empty responses as failures', async () => {
  for (const response of [new Response('{'), new Response(null)]) {
    const p = provider(response);
    await assert.rejects(p.choices({}, questions), /invalid System One response/);
    assert.equal(p.calls.length, 0);
  }
});

test('System One rejects an oversized body while cancel is still pending', async () => {
  const data = bytes(limit + 1);
  let cancelStarted = false;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(data); },
    cancel() {
      cancelStarted = true;
      return new Promise(() => {});
    },
  });
  const p = provider(new Response(stream));
  await assert.rejects(p.choices({}, questions), /jev: response too large/);
  assert.equal(cancelStarted, true);
  assert.equal(p.calls.length, 0);
});

test('System One keeps the size error when cancel rejects', async () => {
  const data = bytes(limit + 1);
  const stream = new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(data); },
    cancel() { return Promise.reject(new Error('cancel failed')); },
  });
  const p = provider(new Response(stream));
  await assert.rejects(p.choices({}, questions), /jev: response too large/);
  assert.equal(p.calls.length, 0);
});

test('System One maps a stream error after headers to an invalid response', async () => {
  const encoded = new TextEncoder().encode(JSON.stringify(payload));
  let pulls = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (pulls++ === 0) {
        controller.enqueue(encoded);
        return;
      }
      controller.error(new Error('connection reset'));
    },
  });
  const p = provider(new Response(stream, { status: 200 }));
  await assert.rejects(p.choices({}, questions), /jev: invalid System One response/);
  assert.equal(p.calls.length, 0);
});

test('System One maps a body ProviderError to an invalid response', async () => {
  const encoded = new TextEncoder().encode(JSON.stringify(payload));
  let pulls = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (pulls++ === 0) {
        controller.enqueue(encoded);
        return;
      }
      throw new ProviderError('jev', 'read interrupted', 429);
    },
  });
  const p = provider(new Response(stream, { status: 200 }));
  await assert.rejects(p.choices({}, questions), (error: unknown) => {
    assert.ok(error instanceof ProviderError);
    assert.equal(error.message, 'jev: invalid System One response');
    assert.equal(error.status, 502);
    return true;
  });
  assert.equal(p.calls.length, 0);
});

test('System One does not retain backing buffers of accepted views', async () => {
  const encoded = new TextEncoder().encode(JSON.stringify(payload));
  // Larger than the cap, so a kept chunk buffer cannot pass the size check.
  const backing = new Uint8Array(limit + 1);
  const accepted: Uint8Array[] = [];
  const copies: Uint8Array[] = [];
  let next = 0;
  const originalSet = Uint8Array.prototype.set;
  Uint8Array.prototype.set = function (this: Uint8Array, src: ArrayLike<number>, offset?: number) {
    if (src instanceof Uint8Array && src.byteLength > 0 && src.buffer === backing.buffer) copies.push(this);
    return originalSet.call(this, src, offset);
  };
  try {
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (next >= encoded.length) { controller.close(); return; }
        if (accepted.length % 2 === 1) {
          const empty = backing.subarray(0, 0);
          accepted.push(empty);
          controller.enqueue(empty);
          return;
        }
        const at = next;
        backing[at] = encoded[next++]!;
        const view = backing.subarray(at, at + 1);
        accepted.push(view);
        controller.enqueue(view);
      },
    });
    const p = provider(new Response(stream));
    const result = await p.choices({}, questions);
    assert.equal(result.decision?.choice, 'yes');
    assert.equal(p.calls.length, 1);
  } finally {
    Uint8Array.prototype.set = originalSet;
  }
  const nonempty = accepted.filter(view => view.byteLength > 0);
  assert.equal(nonempty.length, encoded.length);
  assert.ok(accepted.some(view => view.byteLength === 0));
  assert.equal(copies.length, nonempty.length);
  assert.ok(backing.buffer.byteLength > limit);
  for (const view of nonempty) assert.equal(view.buffer, backing.buffer);
  for (const dest of copies) {
    assert.ok(dest.buffer.byteLength <= limit);
    assert.notEqual(dest.buffer, backing.buffer);
  }
});
