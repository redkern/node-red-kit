'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createVirtualClock, createFakeCoord } = require('../../testing');
const { createCoord } = require('../../redis');
const { coordContract } = require('../contract/coord-contract.js');

const clock = createVirtualClock(1_700_000_000_000);
const fake = createFakeCoord({ clock });

const contract = coordContract({
  label: 'fake',
  coord: () => fake,
  wait: async (ms) => { clock.advance(ms); },
  now: async () => clock.now(),
  prefix: 'redkern-unit'
});

test('KIT-CRD-2 fake gcra allows the burst, denies with a retry hint, and recovers', () => contract['KIT-CRD-2 gcra allows the burst, denies with a retry hint, and recovers']());
test('KIT-CRD-3 fake windowLimit checks every window atomically and reports retry time', () => contract['KIT-CRD-3 windowLimit checks every window atomically and reports retry time']());
test('KIT-CRD-4 fake claim, commit and release follow the token', () => contract['KIT-CRD-4 claim, commit and release follow the token']());
test('KIT-CRD-5 fake semaphore bounds holders, keeps fences, and expires leases', () => contract['KIT-CRD-5 semaphore bounds holders, keeps fences, and expires leases']());
test('KIT-CRD-6 fake delayed queue schedules, claims, acks, nacks and expires visibility', () => contract['KIT-CRD-6 delayed queue schedules, claims, acks, nacks and expires visibility']());
test('KIT-CRD-6 fake cancelByTag works in batches', () => contract['KIT-CRD-6 cancelByTag works in batches']());
test('KIT-CRD-6 fake claim orders equal due times by id and honours the batch size', () => contract['KIT-CRD-6 claim orders equal due times by id and honours the batch size']());
test('KIT-CRD-7 fake tickLock admits one caller per scheduled tick', () => contract['KIT-CRD-7 tickLock admits one caller per scheduled tick']());
test('KIT-CRD-8 fake casHash applies hash and queue changes only on the expected revision', () => contract['KIT-CRD-8 casHash applies hash and queue changes only on the expected revision']());

test('KIT-CRD-9 virtual clock and fake coord validate their inputs', () => {
  const local = createVirtualClock();
  assert.equal(local.now(), 0);
  assert.equal(local.advance(5), 5);
  assert.equal(local.set(100), 100);
  assert.throws(() => local.advance(-1), /non-negative/);
  assert.throws(() => local.set(-1), /timestamp/);
  assert.throws(() => createVirtualClock(1.5), /timestamp/);
  assert.throws(() => createFakeCoord(), /clock is required/);
  assert.throws(() => createFakeCoord({ clock: {} }), /clock is required/);
});

/** Builds a client whose script commands return queued replies and record their arguments. */
function scriptedClient(replies = {}) {
  const calls = [];
  const client = {
    defined: {},
    defineCommand(name, definition) {
      this.defined[name] = definition;
      this[name] = async (...args) => {
        calls.push([name, ...args]);
        const queue = replies[name.replace('redkernCoord1', '')] || [];
        return queue.shift();
      };
    },
    async set(...args) { calls.push(['set', ...args]); return replies.set.shift(); },
    async hgetall(...args) { calls.push(['hgetall', ...args]); return replies.hgetall.shift(); }
  };
  return { client, calls };
}

test('KIT-CRD-1 createCoord defines versioned scripts once per client and requires a client', () => {
  assert.throws(() => createCoord(), /ioredis client is required/);
  const { client } = scriptedClient();
  const coord = createCoord(client);
  assert.ok(Object.isFrozen(coord));
  assert.deepEqual(Object.keys(client.defined).sort(), ['redkernCoord1Cas', 'redkernCoord1Claim', 'redkernCoord1Gcra', 'redkernCoord1Queue', 'redkernCoord1Semaphore', 'redkernCoord1Window']);
  assert.equal(client.defined.redkernCoord1Cas.numberOfKeys, 2);
  const before = client.redkernCoord1Gcra;
  createCoord(client);
  assert.equal(client.redkernCoord1Gcra, before);
});

test('KIT-CRD-10 createCoord maps script replies and passes the documented arguments', async () => {
  const { client, calls } = scriptedClient({
    Gcra: [[1, 4, 0, 100], [0, 0, 50, 200]],
    Window: [[1, 0, 1, 1], [0, 250, 2]],
    Claim: ['new', 1, 0, 0, 1],
    Semaphore: [[1, 3, 1], [0, 0, 1], 1, 0, 2],
    Queue: ['added', 1, [2, 1], [['j', 'd', '7', 1, '1000']], 1, 0, 1, [3, 1, 2]],
    Cas: [[1, 1], [0, 4]],
    set: ['OK', null],
    hgetall: [{ rev: '2', step: 'a' }, {}]
  });
  const coord = createCoord(client);
  const key = 'k:{t}';
  assert.deepEqual(await coord.gcra(key, { rate: 5, periodMs: 1000 }), { allowed: true, remaining: 4, retryAfterMs: 0, resetAfterMs: 100 });
  assert.deepEqual(await coord.gcra(key, { rate: 5, periodMs: 1000, burst: 1, cost: 1 }), { allowed: false, remaining: 0, retryAfterMs: 50, resetAfterMs: 200 });
  assert.deepEqual(calls[0], ['redkernCoord1Gcra', key, 5, 1000, 5, 1]);
  assert.deepEqual(await coord.windowLimit(key, { windows: [{ limit: 2, periodMs: 10 }, { limit: 3, periodMs: 20 }] }), {
    allowed: true, retryAfterMs: 0, windows: [{ limit: 2, periodMs: 10, used: 1 }, { limit: 3, periodMs: 20, used: 1 }]
  });
  assert.deepEqual((await coord.windowLimit(key, { windows: [{ limit: 2, periodMs: 10 }], consume: false })).allowed, false);
  assert.deepEqual(calls[3], ['redkernCoord1Window', key, 1, 0, 2, 10]);
  assert.deepEqual(await coord.claim(key, { token: 't', pendingTtlMs: 5 }), { state: 'new' });
  assert.equal(await coord.commit(key, { token: 't', doneTtlMs: 5 }), true);
  assert.equal(await coord.commit(key, { token: 't', doneTtlMs: 5 }), false);
  assert.equal(await coord.release(key, { token: 't' }), false);
  assert.equal(await coord.release(key, { token: 't' }), true);
  const semaphore = coord.semaphore(key, { max: 1, leaseMs: 10 });
  assert.ok(Object.isFrozen(semaphore));
  assert.deepEqual(await semaphore.acquire('a'), { acquired: true, fence: 3, holders: 1 });
  assert.deepEqual(await semaphore.acquire('b'), { acquired: false, fence: null, holders: 1 });
  assert.equal(await semaphore.renew('a'), true);
  assert.equal(await semaphore.release('a'), false);
  assert.equal(await semaphore.count(), 2);
  const queue = coord.delayedQueue(key, { visibilityMs: 10 });
  assert.equal(await queue.add('j', 1000, 'd', { tags: ['x'], expiresAt: 2000 }), 'added');
  assert.equal(calls.at(-1)[3], JSON.stringify({ id: 'j', dueAt: 1000, data: 'd', onExists: 'keep', tags: ['x'], expiresAt: 2000 }));
  assert.equal(await queue.cancel('j'), true);
  assert.deepEqual(await queue.cancelByTag('x', { batch: 5 }), { removed: 2, more: true });
  assert.deepEqual(await queue.claim(1), [{ id: 'j', data: 'd', token: '7', attempts: 1, dueAt: 1000 }]);
  assert.equal(await queue.ack('j', '7'), true);
  assert.equal(await queue.nack('j', '7', 5), false);
  assert.equal(await queue.extend('j', '7', 5), true);
  assert.deepEqual(await queue.stats(), { scheduled: 3, ready: 1, processing: 2 });
  assert.equal(await coord.tickLock(key, { scheduledAt: 60000, ttlMs: 10, token: 'p' }), true);
  assert.deepEqual(calls.at(-1), ['set', 'k:{t}:60000', 'p', 'PX', 10, 'NX']);
  assert.equal(await coord.tickLock(key, { scheduledAt: 60000, ttlMs: 10, token: 'p' }), false);
  assert.deepEqual(await coord.casHash(key, { expectRev: 0, set: { a: '1' }, queue: { key: 'q:{t}', add: [{ id: 'j', dueAt: 1, data: 'x' }] } }), { ok: true, rev: 1 });
  assert.deepEqual(calls.at(-1).slice(0, 4), ['redkernCoord1Cas', key, 'q:{t}', 0]);
  assert.deepEqual(JSON.parse(calls.at(-1)[4]), { set: { a: '1' }, unset: [], queue: { cancelTags: [], cancel: [], add: [{ id: 'j', dueAt: 1, data: 'x', onExists: 'keep', tags: [] }] } });
  assert.deepEqual(await coord.casHash(key, { expectRev: 3 }), { ok: false, rev: 4 });
  assert.deepEqual(calls.at(-1).slice(0, 4), ['redkernCoord1Cas', key, key, 3]);
  assert.deepEqual(await coord.readHash(key), { rev: 2, fields: { step: 'a' } });
  assert.deepEqual(await coord.readHash(key), { rev: 0, fields: {} });
});

test('KIT-CRD-1 primitives reject invalid keys and options before any I/O', async () => {
  for (const coord of [fake, createCoord(scriptedClient().client)]) {
    for (const bad of ['plain', 'a:{}', 'a:{x}:{y}', 7, `{${'x'.repeat(600)}}`]) {
      await assert.rejects(coord.gcra(bad, { rate: 1, periodMs: 1 }), /hash tag/);
    }
    const key = 'k:{v}';
    await assert.rejects(coord.gcra(key), /rate must be/);
    await assert.rejects(coord.gcra(key, null), /must be an object/);
    await assert.rejects(coord.gcra(key, []), /must be an object/);
    await assert.rejects(coord.gcra(key, { rate: 1, periodMs: 1, extra: 1 }), /unsupported gcra option: extra/);
    await assert.rejects(coord.gcra(key, { rate: 1, periodMs: 0 }), /periodMs/);
    await assert.rejects(coord.gcra(key, { rate: 1, periodMs: 1, burst: 1, cost: 2 }), /cost must not exceed burst/);
    await assert.rejects(coord.windowLimit(key, { windows: [] }), /1 to 4/);
    await assert.rejects(coord.windowLimit(key, { windows: 'x' }), /1 to 4/);
    await assert.rejects(coord.windowLimit(key, { windows: [{ limit: 1001, periodMs: 1 }] }), /limit/);
    await assert.rejects(coord.windowLimit(key, { windows: [{ limit: 1, periodMs: 1 }, { limit: 2, periodMs: 1 }] }), /distinct/);
    await assert.rejects(coord.windowLimit(key, { windows: [{ limit: 1, periodMs: 1 }], cost: 2 }), /smallest limit/);
    await assert.rejects(coord.windowLimit(key, { windows: [{ limit: 1, periodMs: 1 }], consume: 'no' }), /consume/);
    await assert.rejects(coord.claim(key, { token: 'bad token', pendingTtlMs: 1 }), /token must match/);
    await assert.rejects(coord.claim(key, { token: 't' }), /pendingTtlMs/);
    await assert.rejects(coord.commit(key, { token: 't', pendingTtlMs: 1 }), /unsupported claim option/);
    await assert.rejects(coord.release(key, { token: 't', doneTtlMs: 1 }), /unsupported claim option/);
    assert.throws(() => coord.semaphore(key, { max: 10001, leaseMs: 1 }), /max/);
    const semaphore = coord.semaphore(key, { max: 1, leaseMs: 1 });
    for (const method of ['acquire', 'renew', 'release']) await assert.rejects(semaphore[method](''), /token must match/);
    assert.throws(() => coord.delayedQueue(key, {}), /visibilityMs/);
    const queue = coord.delayedQueue(key, { visibilityMs: 1 });
    await assert.rejects(queue.add('j', 1, 7), /data must be a string/);
    await assert.rejects(queue.add('j', 1, 'x'.repeat(512 * 1024 + 1)), /512 KiB/);
    await assert.rejects(queue.add('j', -1, 'x'), /dueAt/);
    await assert.rejects(queue.add('j', 1, 'x', { onExists: 'error' }), /keep or replace/);
    await assert.rejects(queue.add('j', 1, 'x', { tags: 'x' }), /tags must be an array/);
    await assert.rejects(queue.add('j', 1, 'x', { tags: Array.from({ length: 33 }, (_, i) => `t${i}`) }), /at most 32/);
    await assert.rejects(queue.add('j', 1, 'x', { tags: ['bad tag'] }), /tag must match/);
    await assert.rejects(queue.add('j', 1, 'x', { expiresAt: 1.5 }), /expiresAt/);
    await assert.rejects(queue.cancel('bad id'), /id must match/);
    await assert.rejects(queue.cancelByTag('t', { batch: 1001 }), /batch/);
    await assert.rejects(queue.cancelByTag('bad tag'), /tag must match/);
    await assert.rejects(queue.claim(0), /n must be/);
    await assert.rejects(queue.ack('j', ''), /token must match/);
    await assert.rejects(queue.nack('j', 't', -1), /retryAt/);
    await assert.rejects(queue.extend('j', 't', 0), /ms must be/);
    await assert.rejects(coord.tickLock(key, { scheduledAt: 1, ttlMs: 1 }), /token must match/);
    await assert.rejects(coord.casHash(key, { expectRev: -1 }), /expectRev/);
    await assert.rejects(coord.casHash(key, { expectRev: 0, set: [] }), /set must be an object/);
    await assert.rejects(coord.casHash(key, { expectRev: 0, set: { rev: '1' } }), /rev is managed/);
    await assert.rejects(coord.casHash(key, { expectRev: 0, set: { a: 1 } }), /strings/);
    await assert.rejects(coord.casHash(key, { expectRev: 0, unset: 'a' }), /unset must be an array/);
    await assert.rejects(coord.casHash(key, { expectRev: 0, unset: ['rev'] }), /rev is managed/);
    await assert.rejects(coord.casHash(key, { expectRev: 0, queue: { key: 'q:{other}' } }), /same hash tag/);
    await assert.rejects(coord.casHash(key, { expectRev: 0, queue: { key: 'q:{v}', add: {} } }), /must be arrays/);
    await assert.rejects(coord.casHash(key, { expectRev: 0, queue: { key: 'q:{v}', add: [{ id: 'j', dueAt: 1, data: 'x', bad: 1 }] } }), /unsupported queue add option/);
    await assert.rejects(coord.readHash('nokey'), /hash tag/);
  }
});
