'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const net = require('node:net');
const { once } = require('node:events');
const Redis = require('ioredis');
const { createRedisClient, createCoord, createRedisBreakerStore, queueScriptLibrary } = require('../../redis');
const { createBreaker } = require('../..');
const { coordContract } = require('../contract/coord-contract.js');

let redisProcess;
let redisPort;
let redisHost;
let handle;

async function reservePort() {
  const server = net.createServer();
  await new Promise((resolve, reject) => server.listen(0, '127.0.0.1', (error) => error ? reject(error) : resolve()));
  const port = server.address().port;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

async function waitForPort(port, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      await new Promise((resolve, reject) => {
        const socket = net.createConnection({ host: '127.0.0.1', port });
        socket.once('connect', () => { socket.destroy(); resolve(); });
        socket.once('error', reject);
      });
      return;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }
  throw new Error(`redis-server did not listen on ${port}`);
}

test.before(async () => {
  redisHost = process.env.REDIS_HOST || '127.0.0.1';
  if (process.env.REDIS_PORT) {
    redisPort = Number(process.env.REDIS_PORT);
    await waitForPort(redisPort);
  } else {
    redisPort = await reservePort();
    redisProcess = spawn('redis-server', [
      '--bind', '127.0.0.1', '--port', String(redisPort), '--save', '', '--appendonly', 'no', '--protected-mode', 'no'
    ], { stdio: 'ignore' });
    const spawnFailed = once(redisProcess, 'error').then(([error]) => {
      throw new Error(`redis-server could not start: ${error.code || error.message}; set REDIS_HOST/REDIS_PORT to use an external Redis`);
    });
    await Promise.race([waitForPort(redisPort), spawnFailed]);
  }
  handle = connect();
  await handle.connect();
});

test.after(async () => {
  await handle?.close();
  if (redisProcess && redisProcess.exitCode === null) {
    redisProcess.kill('SIGTERM');
    await Promise.race([once(redisProcess, 'exit'), new Promise((resolve) => setTimeout(resolve, 1000))]);
  }
});

function connect() {
  return createRedisClient({
    ioredis: Redis,
    domain: 'redis',
    configId: 'coord-integration-config',
    role: 'shared',
    mode: 'standalone',
    host: redisHost,
    port: redisPort,
    logger: { error: () => {} }
  });
}

const contract = coordContract({
  label: 'redis',
  coord: () => createCoord(handle.client),
  wait: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now: async () => {
    const [seconds, micros] = await handle.client.time();
    return Number(seconds) * 1000 + Math.floor(Number(micros) / 1000);
  },
  prefix: 'redkern-it'
});

test('KIT-CRD-2 redis gcra allows the burst, denies with a retry hint, and recovers', () => contract['KIT-CRD-2 gcra allows the burst, denies with a retry hint, and recovers']());
test('KIT-CRD-3 redis windowLimit checks every window atomically and reports retry time', () => contract['KIT-CRD-3 windowLimit checks every window atomically and reports retry time']());
test('KIT-CRD-4 redis claim, commit and release follow the token', () => contract['KIT-CRD-4 claim, commit and release follow the token']());
test('KIT-CRD-5 redis semaphore bounds holders, keeps fences, and expires leases', () => contract['KIT-CRD-5 semaphore bounds holders, keeps fences, and expires leases']());
test('KIT-CRD-6 redis delayed queue schedules, claims, acks, nacks and expires visibility', () => contract['KIT-CRD-6 delayed queue schedules, claims, acks, nacks and expires visibility']());
test('KIT-CRD-6 redis cancelByTag works in batches', () => contract['KIT-CRD-6 cancelByTag works in batches']());
test('KIT-CRD-6 redis claim orders equal due times by id and honours the batch size', () => contract['KIT-CRD-6 claim orders equal due times by id and honours the batch size']());
test('composable queue scripts interoperate with the public delayed queue', async () => {
  const key = `redkern-it:queue-script:{${process.pid}}`;
  const client = handle.client;
  client.defineCommand('testQueueScriptPut', { numberOfKeys: 1, lua: `${queueScriptLibrary}
if not q_valid_types(KEYS[1]) then return redis.error_reply('WRONG_QUEUE_TYPE') end
return q_put_untagged(KEYS[1], ARGV[1], ARGV[2], tonumber(ARGV[3]), tonumber(ARGV[4])) and 1 or 0
` });
  client.defineCommand('testQueueScriptInspectRemove', { numberOfKeys: 1, lua: `${queueScriptLibrary}
local item = q_claimed(KEYS[1], ARGV[1], ARGV[2])
if not item then return {} end
q_remove(KEYS[1], ARGV[1])
return {item.data, item.attempts}
` });
  const queue = createCoord(client).delayedQueue(key, { visibilityMs: 1000 });
  const now = Date.now() - 10;
  assert.equal(await client.testQueueScriptPut(key, 'a', 'payload', now, 2), 1);
  assert.equal(await client.testQueueScriptPut(key, 'a', 'other', now, 0), 0);
  const item = (await queue.claim(1))[0];
  assert.equal(item.attempts, 3);
  assert.deepEqual(await client.testQueueScriptInspectRemove(key, item.id, 'stale'), []);
  assert.deepEqual(await client.testQueueScriptInspectRemove(key, item.id, item.token), ['payload', 3]);
  assert.deepEqual(await queue.stats(), { scheduled: 0, ready: 0, processing: 0 });
});
test('KIT-CRD-7 redis tickLock admits one caller per scheduled tick', () => contract['KIT-CRD-7 tickLock admits one caller per scheduled tick']());
test('KIT-CRD-8 redis casHash applies hash and queue changes only on the expected revision', () => contract['KIT-CRD-8 casHash applies hash and queue changes only on the expected revision']());

test('KIT-CRD-10 coord keys follow the documented formats', async () => {
  const coord = createCoord(handle.client);
  const tag = `formats-${process.pid}`;
  const base = (name) => `redkern-it:${name}:{${tag}}`;
  await coord.gcra(base('g'), { rate: 1, periodMs: 1000 });
  await coord.windowLimit(base('w'), { windows: [{ limit: 1, periodMs: 1000 }] });
  await coord.claim(base('c'), { token: 'tok', pendingTtlMs: 1000 });
  await coord.semaphore(base('s'), { max: 1, leaseMs: 1000 }).acquire('h');
  await coord.delayedQueue(base('q'), { visibilityMs: 1000 }).add('j', 1, 'd', { tags: ['t'] });
  await coord.delayedQueue(base('q'), { visibilityMs: 1000 }).claim(1);
  await coord.tickLock(base('t'), { scheduledAt: 5, ttlMs: 1000, token: 'p' });
  const keys = (await handle.client.keys(`redkern-it:*:{${tag}}*`)).sort();
  assert.deepEqual(keys, [
    base('c'), base('g'),
    `${base('q')}:data`, `${base('q')}:meta`, `${base('q')}:proc`, `${base('q')}:seq`, `${base('q')}:tag:t`,
    base('s'), `${base('s')}:fence`, `${base('s')}:tokens`,
    `${base('t')}:5`,
    base('w'), `${base('w')}:seq`
  ].sort());
  assert.equal(await handle.client.get(base('c')), 'p:tok');
  assert.equal(await handle.client.pttl(`${base('q')}:meta`), -1);
  assert.equal(await handle.client.pttl(`${base('s')}:fence`), -1);
  assert.ok(await handle.client.pttl(base('g')) > 0);
});

test('KIT-BRK-11 Redis breaker store keeps one hash, CAS transitions, and expiring probe slots', async () => {
  const key = `redkern-it:cb:{brk-${process.pid}}`;
  const store = createRedisBreakerStore(handle, { key, ttlMs: 60000 });
  assert.equal(await store.read(), null);
  const won = await store.transition(0, { state: 'open', generation: 1, openUntil: 5, openMs: 10 });
  assert.deepEqual(won, { won: true, record: { state: 'open', generation: 1, openUntil: 5, openMs: 10 } });
  const lost = await store.transition(0, { state: 'open', generation: 1, openUntil: 9, openMs: 10 });
  assert.deepEqual(lost, { won: false, record: { state: 'open', generation: 1, openUntil: 5, openMs: 10 } });
  assert.equal(await store.acquireProbe(1, 1, 1000), null);
  await store.transition(1, { state: 'halfOpen', generation: 2, openUntil: 5, openMs: 10 });
  assert.deepEqual(await store.read(), { state: 'halfOpen', generation: 2, openUntil: 5, openMs: 10 });
  const slot = await store.acquireProbe(2, 1, 100);
  assert.equal(typeof slot, 'string');
  assert.equal(await store.acquireProbe(2, 1, 100), null);
  assert.equal(await store.acquireProbe(1, 1, 100), null);
  await new Promise((resolve) => setTimeout(resolve, 150));
  const second = await store.acquireProbe(2, 1, 1000);
  assert.notEqual(second, null);
  assert.ok(await handle.client.pttl(`${key}:probes`) > 0);
  assert.equal(await store.settleProbe(2, slot, 'success'), 0);
  assert.equal(await store.settleProbe(2, second, 'success'), 1);
  assert.equal(await store.settleProbe(1, second, 'success'), -1);
  assert.ok(await handle.client.pttl(key) > 0);
});

test('KIT-BRK-13 two breakers race on one Redis store and exactly one transition wins', async () => {
  const key = `redkern-it:cb:{race-${process.pid}}`;
  const changes = [];
  const make = (id) => createBreaker({
    name: `race-${id}`,
    store: createRedisBreakerStore(handle, { key }),
    isFailure: () => true,
    consecutiveFailures: 1,
    stateCacheMs: 0,
    openMs: 200,
    closeAfterSuccesses: 1,
    onStateChange: (change) => changes.push({ id, ...change })
  });
  const a = make('a');
  const b = make('b');
  const [pa, pb] = await Promise.all([a.acquire(), b.acquire()]);
  await Promise.all([pa.failure(new Error('x')), pb.failure(new Error('y'))]);
  assert.equal(changes.filter((change) => change.to === 'open').length, 1);
  assert.equal((await a.acquire()).allowed, false);
  assert.equal((await b.acquire()).allowed, false);
  await new Promise((resolve) => setTimeout(resolve, 220));
  const [qa, qb] = await Promise.all([a.acquire(), b.acquire()]);
  assert.equal([qa, qb].filter((permit) => permit.allowed).length, 1);
  assert.equal(changes.filter((change) => change.to === 'halfOpen').length, 1);
  await [qa, qb].find((permit) => permit.allowed).success();
  assert.equal(changes.at(-1).to, 'closed');
  assert.equal((await b.acquire()).allowed, true);
  a.close();
  b.close();
});

test('KIT-BRK-11 breaker keeps working on local state when Redis is unavailable', async () => {
  const offline = connect();
  const warnings = [];
  const breaker = createBreaker({
    name: 'offline',
    store: createRedisBreakerStore(offline, { key: `redkern-it:cb:{offline-${process.pid}}` }),
    isFailure: () => true,
    consecutiveFailures: 2,
    stateCacheMs: 0,
    logger: { warn: (...args) => warnings.push(args) }
  });
  await offline.close();
  for (let index = 0; index < 2; index += 1) await (await breaker.acquire()).failure(new Error('down'));
  const denied = await breaker.acquire();
  assert.equal(denied.allowed, false);
  assert.equal(breaker.snapshot().state, 'open');
  assert.equal(warnings.length, 1);
});
