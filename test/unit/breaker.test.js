'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createBreaker, createMemoryBreakerStore } = require('../..');
const { createRedisBreakerStore } = require('../../redis');

function setup(options = {}) {
  let time = 1_000_000;
  const clock = { now: () => time, advance: (ms) => { time += ms; } };
  const changes = [];
  const warnings = [];
  const store = options.store || createMemoryBreakerStore();
  const breaker = createBreaker({
    name: 'api',
    store,
    isFailure: (error) => error?.failed !== false,
    now: clock.now,
    stateCacheMs: 0,
    onStateChange: (change) => changes.push(change),
    logger: { warn: (...args) => warnings.push(args) },
    ...options.breaker
  });
  return { breaker, clock, changes, warnings, store };
}

async function fail(breaker, count = 1) {
  for (let index = 0; index < count; index += 1) {
    const permit = await breaker.acquire();
    assert.equal(permit.allowed, true);
    await permit.failure(new Error('boom'));
  }
}

async function succeed(breaker, count = 1) {
  for (let index = 0; index < count; index += 1) await (await breaker.acquire()).success();
}

test('KIT-BRK-1 createBreaker validates options and rejects unknown keys', () => {
  const store = createMemoryBreakerStore();
  const base = { name: 'api', store, isFailure: () => true };
  assert.throws(() => createBreaker(), /options are required/);
  assert.throws(() => createBreaker([]), /options are required/);
  assert.throws(() => createBreaker({ ...base, extra: 1 }), /unsupported breaker option: extra/);
  assert.throws(() => createBreaker({ ...base, name: 'bad name' }), /name must match/);
  assert.throws(() => createBreaker({ ...base, store: {} }), /store must implement/);
  assert.throws(() => createBreaker({ ...base, store: undefined }), /store must implement/);
  assert.throws(() => createBreaker({ ...base, isFailure: undefined }), /isFailure is required/);
  assert.throws(() => createBreaker({ ...base, onStateChange: 1 }), /onStateChange must be a function/);
  assert.throws(() => createBreaker({ ...base, now: 'x' }), /now must be a function/);
  assert.throws(() => createBreaker({ ...base, logger: {} }), /logger must provide warn/);
  assert.throws(() => createBreaker({ ...base, logger: null }), /logger must provide warn/);
  assert.throws(() => createBreaker({ ...base, failureRate: 101 }), /failureRate must be an integer from 1 to 100/);
  assert.throws(() => createBreaker({ ...base, minRequests: 0 }), /minRequests must be an integer of at least 1/);
  assert.throws(() => createBreaker({ ...base, windowMs: 1.5 }), /windowMs/);
  assert.throws(() => createBreaker({ ...base, openMs: 10, maxOpenMs: 5 }), /openMs must not exceed maxOpenMs/);
  const breaker = createBreaker(base);
  assert.ok(Object.isFrozen(breaker));
  assert.equal(breaker.name, 'api');
});

test('KIT-BRK-2 defaults trip on 10 consecutive failures and hold for 30 seconds', async () => {
  let time = 0;
  const breaker = createBreaker({ name: 'api', store: createMemoryBreakerStore(), isFailure: () => true, now: () => time });
  await fail(breaker, 9);
  assert.equal(breaker.snapshot().state, 'closed');
  await fail(breaker, 1);
  time += 1000;
  const denied = await breaker.acquire();
  assert.deepEqual(denied, { allowed: false, state: 'open', retryAfterMs: 29000, openUntil: 30000 });
  const realClock = createBreaker({ name: 'real', store: createMemoryBreakerStore(), isFailure: () => true });
  assert.equal((await realClock.acquire()).allowed, true);
});

test('KIT-BRK-3 failure rate trips, open becomes halfOpen, probes close, and probe failure doubles the open period', async () => {
  const { breaker, clock, changes } = setup({ breaker: { consecutiveFailures: 0, minRequests: 4, failureRate: 50, openMs: 1000, maxOpenMs: 3000, closeAfterSuccesses: 2, halfOpenProbes: 2 } });
  await succeed(breaker, 2);
  await fail(breaker, 1);
  assert.equal(breaker.snapshot().state, 'closed');
  await fail(breaker, 1);
  assert.equal(breaker.snapshot().state, 'open');
  assert.equal(changes[0].reason, 'failureRate');
  clock.advance(1000);
  const probe = await breaker.acquire();
  assert.equal(probe.state, 'halfOpen');
  assert.equal(changes[1].reason, 'timeElapsed');
  await probe.failure(new Error('still down'));
  assert.deepEqual([changes[2].to, changes[2].reason, changes[2].openUntil], ['open', 'probeFailed', clock.now() + 2000]);
  clock.advance(2000);
  await (await breaker.acquire()).failure(new Error('again'));
  assert.equal(changes.at(-1).openUntil, clock.now() + 3000);
  clock.advance(3000);
  const first = await breaker.acquire();
  const second = await breaker.acquire();
  await first.success();
  assert.equal(breaker.snapshot().state, 'halfOpen');
  await second.success();
  assert.deepEqual([changes.at(-1).to, changes.at(-1).reason], ['closed', 'probesSucceeded']);
  await fail(breaker, 2);
  await succeed(breaker, 2);
  await fail(breaker, 1);
  assert.deepEqual([changes.at(-1).to, changes.at(-1).openUntil], ['open', clock.now() + 1000]);
});

test('KIT-BRK-3 failures outside the window do not count toward the rate', async () => {
  const { breaker, clock } = setup({ breaker: { consecutiveFailures: 0, minRequests: 2, failureRate: 100, windowMs: 1000 } });
  await fail(breaker, 1);
  clock.advance(1100);
  await succeed(breaker, 1);
  await fail(breaker, 1);
  assert.equal(breaker.snapshot().state, 'closed');
  assert.deepEqual(breaker.snapshot().window, { requests: 2, failures: 1 });
});

test('KIT-BRK-4 permits settle once and isFailure decides what counts', async () => {
  const { breaker } = setup({ breaker: { consecutiveFailures: 2 } });
  const permit = await breaker.acquire();
  assert.deepEqual(Object.keys(permit), ['allowed', 'state', 'success', 'failure', 'ignore']);
  await permit.failure(Object.assign(new Error('client'), { failed: false }));
  await permit.failure(new Error('ignored second settle'));
  assert.deepEqual(breaker.snapshot().window, { requests: 1, failures: 0 });
  await (await breaker.acquire()).ignore();
  assert.deepEqual(breaker.snapshot().window, { requests: 1, failures: 0 });
  const throwing = setup({ breaker: { consecutiveFailures: 1, isFailure: () => { throw new Error('bad classifier'); } } });
  await (await throwing.breaker.acquire()).failure(new Error('x'));
  assert.equal(throwing.breaker.snapshot().state, 'open');
});

test('KIT-BRK-5 halfOpen admits a bounded number of probes and expired probe slots are reclaimed', async () => {
  const { breaker, clock } = setup({ breaker: { consecutiveFailures: 1, openMs: 100, probeTimeoutMs: 500, closeAfterSuccesses: 1 } });
  await fail(breaker);
  clock.advance(100);
  const probe = await breaker.acquire();
  assert.equal(probe.allowed, true);
  const blocked = await breaker.acquire();
  assert.deepEqual(blocked, { allowed: false, state: 'halfOpen', retryAfterMs: 1, openUntil: clock.now() });
  clock.advance(500);
  const replacement = await breaker.acquire();
  assert.equal(replacement.allowed, true);
  await probe.success();
  assert.equal(breaker.snapshot().state, 'halfOpen');
  await replacement.ignore();
  const last = await breaker.acquire();
  await last.success();
  assert.equal(breaker.snapshot().state, 'closed');
});

test('KIT-BRK-6 late outcomes from an earlier generation are ignored', async () => {
  const { breaker, clock } = setup({ breaker: { consecutiveFailures: 1, openMs: 100, closeAfterSuccesses: 1 } });
  const early = await breaker.acquire();
  await fail(breaker);
  clock.advance(100);
  const probe = await breaker.acquire();
  await early.failure(new Error('late'));
  assert.equal(breaker.snapshot().state, 'halfOpen');
  await probe.success();
  const stale = await breaker.acquire();
  await breaker.forceOpen({ ms: 50 });
  await stale.failure(new Error('late'));
  await probe.failure(new Error('late probe'));
  assert.equal(breaker.snapshot().generation, 4);
  clock.advance(50);
  const staleProbe = await breaker.acquire();
  assert.equal(staleProbe.state, 'halfOpen');
  await breaker.reset();
  await staleProbe.failure(new Error('late probe'));
  assert.equal(breaker.snapshot().state, 'closed');
});

test('KIT-BRK-7 openError carries only the documented fields', async () => {
  const { breaker } = setup({ breaker: { consecutiveFailures: 1 } });
  await fail(breaker);
  const denied = await breaker.acquire();
  const error = breaker.openError(denied);
  assert.equal(error.code, 'CIRCUIT_OPEN');
  assert.equal(error.retryable, true);
  assert.equal(error.retryAfterMs, denied.retryAfterMs);
  assert.equal(error.breaker, 'api');
  assert.deepEqual(Object.keys(error).sort(), ['breaker', 'code', 'retryAfterMs', 'retryable']);
  assert.equal(breaker.openError(undefined).retryAfterMs, 1);
});

test('KIT-BRK-8 a lost compare-and-set adopts the stored state and shared state is cached', async () => {
  const store = createMemoryBreakerStore();
  const a = setup({ store, breaker: { consecutiveFailures: 1, stateCacheMs: 1000 } });
  const b = setup({ store, breaker: { consecutiveFailures: 1, stateCacheMs: 1000 } });
  const pa = await a.breaker.acquire();
  const pb = await b.breaker.acquire();
  await pa.failure(new Error('a'));
  await pb.failure(new Error('b'));
  assert.equal(a.changes.length + b.changes.length, 1);
  assert.equal(b.breaker.snapshot().state, 'open');
  const reads = [];
  const counting = { ...store, read: async () => { reads.push(1); return store.read(); } };
  const cached = setup({ store: counting, breaker: { stateCacheMs: 1000 } });
  await cached.breaker.acquire();
  await cached.breaker.acquire();
  assert.equal(reads.length, 1);
  cached.clock.advance(1000);
  await cached.breaker.acquire();
  assert.equal(reads.length, 2);
});

test('KIT-BRK-9 onStateChange errors are logged and never reach callers', async () => {
  const { breaker, warnings } = setup({ breaker: { consecutiveFailures: 1, onStateChange: () => { throw new Error('listener'); } } });
  await fail(breaker);
  assert.equal(breaker.snapshot().state, 'open');
  assert.match(warnings[0][0], /onStateChange failed/);
  const quiet = setup({ breaker: { consecutiveFailures: 1, logger: undefined, onStateChange: () => { throw 'text'; } } });
  await fail(quiet.breaker);
  const silent = setup({ breaker: { consecutiveFailures: 1, onStateChange: undefined } });
  await fail(silent.breaker);
  assert.equal(silent.breaker.snapshot().state, 'open');
});

test('KIT-BRK-10 forceOpen, reset, snapshot and close support operators', async () => {
  const { breaker, changes, clock } = setup({ breaker: { openMs: 1000 } });
  await breaker.forceOpen();
  assert.deepEqual([changes[0].to, changes[0].reason, changes[0].openUntil], ['open', 'manual', clock.now() + 1000]);
  await breaker.forceOpen({ ms: 50 });
  assert.equal(breaker.snapshot().openUntil, clock.now() + 50);
  await assert.rejects(breaker.forceOpen({ ms: 0 }), /ms must be a positive integer/);
  await breaker.reset();
  assert.deepEqual(breaker.snapshot(), { name: 'api', state: 'closed', openUntil: 0, generation: 3, window: { requests: 0, failures: 0 }, consecutive: 0 });
  breaker.close();
  await assert.rejects(breaker.acquire(), { code: 'BREAKER_CLOSED' });

  const stubborn = createMemoryBreakerStore();
  const conflicting = { ...stubborn, transition: async () => ({ won: false, record: { state: 'closed', generation: 9, openUntil: 0, openMs: 1000 } }) };
  const blocked = setup({ store: conflicting });
  await assert.rejects(blocked.breaker.reset(), { code: 'BREAKER_CONFLICT' });
});

test('KIT-BRK-11 store outages fall back to process-local state, log once per code, and resynchronize', async () => {
  const memory = createMemoryBreakerStore();
  let down = true;
  const guard = (fn) => async (...args) => {
    if (down) throw Object.assign(new Error('offline'), { code: 'ECONNREFUSED' });
    return fn(...args);
  };
  const flaky = {
    read: guard(memory.read),
    transition: guard(memory.transition),
    acquireProbe: guard(memory.acquireProbe),
    settleProbe: guard(memory.settleProbe)
  };
  const { breaker, clock, warnings, changes } = setup({ store: flaky, breaker: { consecutiveFailures: 1, openMs: 100, closeAfterSuccesses: 2 } });
  await fail(breaker);
  assert.equal(breaker.snapshot().state, 'open');
  assert.equal(changes.length, 1);
  clock.advance(100);
  const probe = await breaker.acquire();
  assert.equal(probe.allowed, true);
  assert.equal((await breaker.acquire()).allowed, false);
  await probe.success();
  const next = await breaker.acquire();
  down = false;
  await next.success();
  assert.equal(breaker.snapshot().state, 'closed');
  assert.equal(warnings.length, 1);
  down = true;
  await (await breaker.acquire()).success();
  const odd = { ...flaky, read: async () => { throw new Error('no code'); } };
  const other = setup({ store: odd });
  await other.breaker.acquire();
  assert.match(other.warnings[0][0], /store unavailable/);
  assert.deepEqual(other.warnings[0][1], { code: 'STORE_ERROR' });
  down = false;
  const lostProbe = setup({ store: { ...memory, settleProbe: async () => { throw new Error('gone'); } }, breaker: { consecutiveFailures: 1, openMs: 10, closeAfterSuccesses: 1 } });
  await lostProbe.breaker.reset();
  await fail(lostProbe.breaker);
  lostProbe.clock.advance(10);
  await (await lostProbe.breaker.acquire()).success();
  assert.equal(lostProbe.breaker.snapshot().state, 'closed');
  const failedProbe = setup({ store: { ...memory, settleProbe: async () => { throw new Error('gone'); } }, breaker: { consecutiveFailures: 1, openMs: 10 } });
  await failedProbe.breaker.reset();
  await fail(failedProbe.breaker);
  failedProbe.clock.advance(10);
  await (await failedProbe.breaker.acquire()).failure(new Error('x'));
  assert.equal(failedProbe.breaker.snapshot().state, 'open');
});

test('KIT-BRK-11 memory store compare-and-set, probe slots, and Redis store validation', async () => {
  const store = createMemoryBreakerStore();
  assert.equal(await store.read(), null);
  assert.equal(await store.acquireProbe(0, 1, 10, 0), null);
  assert.equal(await store.settleProbe(0, '1', 'success'), -1);
  await assert.rejects(store.transition(0, { state: 'broken', generation: 1, openUntil: 0, openMs: 1 }), /invalid breaker state/);
  assert.equal((await store.transition(0, { state: 'halfOpen', generation: 1, openUntil: 0, openMs: 1 })).won, true);
  assert.equal(await store.acquireProbe(2, 1, 10, 0), null);
  const slot = await store.acquireProbe(1, 1, 10, 0);
  assert.equal(await store.acquireProbe(1, 1, 10, 5), null);
  assert.equal(await store.settleProbe(1, slot, 'ignore'), 0);
  const again = await store.acquireProbe(1, 1, 10, 5);
  assert.equal(await store.settleProbe(1, again, 'success'), 1);
  assert.equal(await store.settleProbe(1, again, 'success'), 1);

  assert.throws(() => createRedisBreakerStore(), /Redis handle is required/);
  const defined = {};
  const client = { defineCommand: (name, definition) => { defined[name] = definition; client[name] = async () => [1, 'open', 1, 2, 3]; }, hgetall: async () => ({}) };
  assert.throws(() => createRedisBreakerStore({ client }), /options are required/);
  assert.throws(() => createRedisBreakerStore({ client }, { key: 'a:{b}', bad: 1 }), /unsupported breaker store option: bad/);
  assert.throws(() => createRedisBreakerStore({ client }, { key: 'nokey' }), /hash tag/);
  assert.throws(() => createRedisBreakerStore({ client }, { key: 'a:{b}', ttlMs: 10 }), /ttlMs/);
  const redisStore = createRedisBreakerStore({ client }, { key: 'a:{b}' });
  createRedisBreakerStore({ client }, { key: 'a:{c}', ttlMs: 5000 });
  assert.deepEqual(Object.keys(defined).sort(), ['redkernBreaker1Probe', 'redkernBreaker1Settle', 'redkernBreaker1Transition']);
  assert.equal(await redisStore.read(), null);
  client.hgetall = async () => ({ state: 'open', generation: '2', openUntil: '5', openMs: '7' });
  assert.deepEqual(await redisStore.read(), { state: 'open', generation: 2, openUntil: 5, openMs: 7 });
  client.hgetall = async () => null;
  assert.equal(await redisStore.read(), null);
  assert.deepEqual(await redisStore.transition(0, { state: 'open', generation: 1, openUntil: 2, openMs: 3 }), { won: true, record: { state: 'open', generation: 1, openUntil: 2, openMs: 3 } });
  assert.deepEqual(await redisStore.acquireProbe(1, 1, 10), [1, 'open', 1, 2, 3]);
  assert.deepEqual(await redisStore.settleProbe(1, '1', 'success'), [1, 'open', 1, 2, 3]);
});

test('KIT-BRK-12 openUntil is an absolute timestamp from the transitioning clock', async () => {
  const { breaker, clock } = setup({ breaker: { consecutiveFailures: 1, openMs: 250 } });
  await fail(breaker);
  assert.equal(breaker.snapshot().openUntil, clock.now() + 250);
  clock.advance(100);
  assert.equal((await breaker.acquire()).retryAfterMs, 150);
});

test('KIT-BRK-13 concurrent failures in one process start a single transition', async () => {
  const { breaker, changes } = setup({ breaker: { consecutiveFailures: 1 } });
  const permits = await Promise.all([breaker.acquire(), breaker.acquire(), breaker.acquire()]);
  await Promise.all(permits.map((permit) => permit.failure(new Error('x'))));
  assert.equal(changes.length, 1);
});
