'use strict';

const assert = require('node:assert/strict');

/**
 * Shared behavior suite for createCoord (real Redis) and createFakeCoord (virtual clock).
 * @param {{ label: string, coord: () => any, wait: (ms: number) => Promise<void>, now: () => Promise<number>, prefix: string }} context
 */
function coordContract({ label, coord, wait, now, prefix }) {
  let sequence = 0;
  /** @type {Record<string, () => Promise<void>>} */
  const cases = {};
  const key = (name) => `${prefix}:${name}:{${label}-${process.pid}-${(sequence += 1)}}`;

  cases['KIT-CRD-2 gcra allows the burst, denies with a retry hint, and recovers'] = async () => {
    const c = coord();
    const k = key('gcra');
    const options = { rate: 10, periodMs: 1000, burst: 2 };
    const first = await c.gcra(k, options);
    assert.deepEqual([first.allowed, first.remaining, first.retryAfterMs], [true, 1, 0]);
    assert.ok(first.resetAfterMs >= 99 && first.resetAfterMs <= 100);
    const second = await c.gcra(k, options);
    assert.deepEqual([second.allowed, second.remaining], [true, 0]);
    const third = await c.gcra(k, options);
    assert.equal(third.allowed, false);
    assert.equal(third.remaining, 0);
    assert.ok(third.retryAfterMs >= 1 && third.retryAfterMs <= 100, `retryAfterMs ${third.retryAfterMs}`);
    assert.ok(third.resetAfterMs >= 100 && third.resetAfterMs <= 200);
    const heavy = await c.gcra(k, { ...options, cost: 2 });
    assert.equal(heavy.allowed, false);
    await wait(third.retryAfterMs + 20);
    assert.equal((await c.gcra(k, options)).allowed, true);
  };

  cases['KIT-CRD-3 windowLimit checks every window atomically and reports retry time'] = async () => {
    const c = coord();
    const k = key('window');
    const options = { windows: [{ limit: 2, periodMs: 300 }, { limit: 3, periodMs: 5000 }] };
    const probe = await c.windowLimit(k, { ...options, consume: false });
    assert.deepEqual(probe, { allowed: true, retryAfterMs: 0, windows: [{ limit: 2, periodMs: 300, used: 0 }, { limit: 3, periodMs: 5000, used: 0 }] });
    assert.equal((await c.windowLimit(k, options)).allowed, true);
    const second = await c.windowLimit(k, options);
    assert.deepEqual(second.windows.map((window) => window.used), [2, 2]);
    const denied = await c.windowLimit(k, options);
    assert.equal(denied.allowed, false);
    assert.ok(denied.retryAfterMs >= 1 && denied.retryAfterMs <= 300, `retryAfterMs ${denied.retryAfterMs}`);
    assert.deepEqual(denied.windows.map((window) => window.used), [2, 2]);
    await wait(denied.retryAfterMs + 20);
    const third = await c.windowLimit(k, options);
    assert.equal(third.allowed, true);
    assert.deepEqual(third.windows.map((window) => window.used), [1, 3]);
    await wait(320);
    const longDenied = await c.windowLimit(k, options);
    assert.equal(longDenied.allowed, false);
    assert.ok(longDenied.retryAfterMs > 4000);
    const bulk = await c.windowLimit(key('window'), { windows: [{ limit: 5, periodMs: 1000 }], cost: 3 });
    assert.deepEqual(bulk.windows, [{ limit: 5, periodMs: 1000, used: 3 }]);
  };

  cases['KIT-CRD-4 claim, commit and release follow the token'] = async () => {
    const c = coord();
    const k = key('claim');
    assert.deepEqual(await c.claim(k, { token: 'a', pendingTtlMs: 200 }), { state: 'new' });
    assert.deepEqual(await c.claim(k, { token: 'a', pendingTtlMs: 200 }), { state: 'new' });
    assert.deepEqual(await c.claim(k, { token: 'b', pendingTtlMs: 200 }), { state: 'inFlight' });
    assert.equal(await c.commit(k, { token: 'b', doneTtlMs: 1000 }), false);
    assert.equal(await c.release(k, { token: 'b' }), false);
    assert.equal(await c.commit(k, { token: 'a', doneTtlMs: 1000 }), true);
    assert.equal(await c.commit(k, { token: 'a', doneTtlMs: 1000 }), true);
    assert.deepEqual(await c.claim(k, { token: 'b', pendingTtlMs: 200 }), { state: 'done' });
    assert.equal(await c.release(k, { token: 'a' }), false);

    const released = key('claim');
    await c.claim(released, { token: 'a', pendingTtlMs: 1000 });
    assert.equal(await c.release(released, { token: 'a' }), true);
    assert.deepEqual(await c.claim(released, { token: 'b', pendingTtlMs: 100 }), { state: 'new' });
    await wait(150);
    assert.equal(await c.commit(released, { token: 'b', doneTtlMs: 1000 }), false);
    assert.deepEqual(await c.claim(released, { token: 'c', pendingTtlMs: 100 }), { state: 'new' });
  };

  cases['KIT-CRD-5 semaphore bounds holders, keeps fences, and expires leases'] = async () => {
    const c = coord();
    const s = c.semaphore(key('sema'), { max: 2, leaseMs: 200 });
    const a = await s.acquire('a');
    const b = await s.acquire('b');
    assert.deepEqual(a, { acquired: true, fence: 1, holders: 1 });
    assert.deepEqual(b, { acquired: true, fence: 2, holders: 2 });
    assert.deepEqual(await s.acquire('c'), { acquired: false, fence: null, holders: 2 });
    assert.deepEqual(await s.acquire('a'), { acquired: true, fence: 1, holders: 2 });
    assert.equal(await s.release('b'), true);
    assert.equal(await s.release('b'), false);
    assert.deepEqual(await s.acquire('c'), { acquired: true, fence: 3, holders: 2 });
    assert.equal(await s.count(), 2);
    await wait(120);
    assert.equal(await s.renew('a'), true);
    await wait(120);
    assert.equal(await s.renew('c'), false);
    assert.equal(await s.count(), 1);
    assert.equal(await s.renew('zzz'), false);
    assert.deepEqual(await s.acquire('d'), { acquired: true, fence: 4, holders: 2 });
    await wait(250);
    assert.equal(await s.count(), 0);
    assert.deepEqual(await s.acquire('e'), { acquired: true, fence: 5, holders: 1 });
  };

  cases['KIT-CRD-6 delayed queue schedules, claims, acks, nacks and expires visibility'] = async () => {
    const c = coord();
    const q = c.delayedQueue(key('queue'), { visibilityMs: 200 });
    const t = await now();
    assert.equal(await q.add('j1', t - 10, 'one', { tags: ['user:7'] }), 'added');
    assert.equal(await q.add('j1', t - 10, 'ignored'), 'exists');
    assert.equal(await q.add('j2', t - 5, 'two', { tags: ['user:7', 'user:7'] }), 'added');
    assert.equal(await q.add('j3', t + 60000, 'three'), 'added');
    assert.equal(await q.add('j4', t - 1, 'four', { expiresAt: t - 1 }), 'added');
    assert.deepEqual(await q.stats(), { scheduled: 4, ready: 3, processing: 0 });

    const claimed = await q.claim(10);
    assert.deepEqual(claimed.map((job) => [job.id, job.data, job.attempts, job.dueAt]), [['j1', 'one', 1, t - 10], ['j2', 'two', 1, t - 5]]);
    assert.notEqual(claimed[0].token, claimed[1].token);
    assert.deepEqual(await q.stats(), { scheduled: 1, ready: 0, processing: 2 });
    assert.equal(await q.ack('j1', 'wrong'), false);
    assert.equal(await q.ack('missing', 'x'), false);
    assert.equal(await q.ack('j1', claimed[0].token), true);
    assert.equal(await q.ack('j1', claimed[0].token), false);
    assert.equal(await q.extend('j2', claimed[1].token, 1000), true);
    assert.equal(await q.nack('j2', 'wrong', t), false);
    assert.equal(await q.nack('j2', claimed[1].token, t - 1), true);
    assert.equal(await q.extend('j2', claimed[1].token, 1000), false);
    const retried = await q.claim(1);
    assert.deepEqual(retried.map((job) => [job.id, job.attempts, job.dueAt]), [['j2', 2, t - 1]]);

    await wait(250);
    const redelivered = await q.claim(5);
    assert.deepEqual(redelivered.map((job) => [job.id, job.attempts]), [['j2', 3]]);
    assert.equal(await q.ack('j2', retried[0].token), false);
    assert.equal(await q.add('j2', t + 60000, 'two-b', { onExists: 'replace', tags: ['user:8'] }), 'replaced');
    assert.deepEqual(await q.stats(), { scheduled: 2, ready: 0, processing: 0 });
    assert.equal(await q.cancel('j3'), true);
    assert.equal(await q.cancel('j3'), false);
    assert.deepEqual(await q.cancelByTag('user:7'), { removed: 0, more: false });
    assert.deepEqual(await q.cancelByTag('user:8'), { removed: 1, more: false });
    assert.deepEqual(await q.stats(), { scheduled: 0, ready: 0, processing: 0 });
  };

  cases['KIT-CRD-6 cancelByTag works in batches'] = async () => {
    const c = coord();
    const q = c.delayedQueue(key('queue'), { visibilityMs: 1000 });
    const t = await now();
    for (const id of ['a', 'b', 'c']) await q.add(id, t + 60000, id, { tags: ['batch'] });
    assert.deepEqual(await q.cancelByTag('batch', { batch: 2 }), { removed: 2, more: true });
    assert.deepEqual(await q.cancelByTag('batch', { batch: 2 }), { removed: 1, more: false });
    assert.deepEqual(await q.claim(1), []);
  };

  cases['KIT-CRD-6 claim orders equal due times by id and honours the batch size'] = async () => {
    const c = coord();
    const q = c.delayedQueue(key('queue'), { visibilityMs: 1000 });
    const t = await now();
    await q.add('b', t - 5, 'b');
    await q.add('a', t - 5, 'a');
    await q.add('c', t - 5, 'c');
    assert.deepEqual((await q.claim(2)).map((job) => job.id), ['a', 'b']);
    assert.deepEqual((await q.claim(2)).map((job) => job.id), ['c']);
  };

  cases['KIT-CRD-7 tickLock admits one caller per scheduled tick'] = async () => {
    const c = coord();
    const k = key('tick');
    assert.equal(await c.tickLock(k, { scheduledAt: 60000, ttlMs: 1000, token: 'pod-a' }), true);
    assert.equal(await c.tickLock(k, { scheduledAt: 60000, ttlMs: 1000, token: 'pod-b' }), false);
    assert.equal(await c.tickLock(k, { scheduledAt: 120000, ttlMs: 100, token: 'pod-b' }), true);
    await wait(150);
    assert.equal(await c.tickLock(k, { scheduledAt: 120000, ttlMs: 100, token: 'pod-c' }), true);
  };

  cases['KIT-CRD-8 casHash applies hash and queue changes only on the expected revision'] = async () => {
    const c = coord();
    const tag = `${label}-cas-${process.pid}-${(sequence += 1)}`;
    const hash = `${prefix}:journey:{${tag}}`;
    const queueKey = `${prefix}:timers:{${tag}}`;
    const q = c.delayedQueue(queueKey, { visibilityMs: 1000 });
    const t = await now();
    assert.deepEqual(await c.casHash(hash, {
      expectRev: 0,
      set: { step: 'welcome', status: 'active' },
      queue: { key: queueKey, add: [{ id: 'wait-1', dueAt: t + 60000, data: 'w', tags: ['enrollment:1'] }, { id: 'wait-2', dueAt: t + 60000, data: 'x' }] }
    }), { ok: true, rev: 1 });
    assert.deepEqual(await c.readHash(hash), { rev: 1, fields: { step: 'welcome', status: 'active' } });
    assert.deepEqual(await c.readHash(`${prefix}:absent:{${tag}}`), { rev: 0, fields: {} });
    assert.deepEqual(await q.stats(), { scheduled: 2, ready: 0, processing: 0 });
    assert.deepEqual(await c.casHash(hash, { expectRev: 0, set: { step: 'lost' } }), { ok: false, rev: 1 });
    assert.deepEqual(await c.casHash(hash, {
      expectRev: 1,
      set: { step: 'done' },
      unset: ['status'],
      queue: { key: queueKey, cancelTags: ['enrollment:1'], cancel: ['wait-2'], add: [{ id: 'wait-3', dueAt: t - 1, data: 'y', onExists: 'replace' }] }
    }), { ok: true, rev: 2 });
    assert.deepEqual(await c.readHash(hash), { rev: 2, fields: { step: 'done' } });
    assert.deepEqual((await q.claim(5)).map((job) => job.id), ['wait-3']);
    assert.deepEqual(await c.casHash(hash, { expectRev: 2, queue: { key: queueKey, cancel: ['wait-3'] } }), { ok: true, rev: 3 });
    assert.deepEqual(await q.stats(), { scheduled: 0, ready: 0, processing: 0 });
  };
  return cases;
}

module.exports = { coordContract };
