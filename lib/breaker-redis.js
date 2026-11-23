'use strict';

const { checkKey } = require('./coord-shared.js');

const PREFIX = 'redkernBreaker1';

const RECORD = `
local function record(flag)
  local v = redis.call('HMGET', KEYS[1], 'state', 'generation', 'openUntil', 'openMs')
  return { flag, v[1] or 'closed', tonumber(v[2] or '0'), tonumber(v[3] or '0'), tonumber(v[4] or '0') }
end
`;

const SCRIPTS = Object.freeze({
  Transition: Object.freeze({
    numberOfKeys: 2,
    lua: `${RECORD}
local generation = tonumber(redis.call('HGET', KEYS[1], 'generation') or '0')
if generation ~= tonumber(ARGV[1]) then return record(0) end
redis.call('HSET', KEYS[1], 'state', ARGV[2], 'generation', ARGV[3], 'openUntil', ARGV[4], 'openMs', ARGV[5], 'successes', 0)
redis.call('DEL', KEYS[2])
redis.call('PEXPIRE', KEYS[1], ARGV[6])
return record(1)
`
  }),
  Probe: Object.freeze({
    numberOfKeys: 2,
    lua: `
local v = redis.call('HMGET', KEYS[1], 'state', 'generation')
if v[1] ~= 'halfOpen' or tonumber(v[2]) ~= tonumber(ARGV[1]) then return false end
local t = redis.call('TIME')
local now = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
redis.call('ZREMRANGEBYSCORE', KEYS[2], '-inf', now)
if redis.call('ZCARD', KEYS[2]) >= tonumber(ARGV[2]) then return false end
local slot = redis.call('HINCRBY', KEYS[1], 'probeSeq', 1)
redis.call('ZADD', KEYS[2], now + tonumber(ARGV[3]), slot)
redis.call('PEXPIRE', KEYS[2], ARGV[4])
redis.call('PEXPIRE', KEYS[1], ARGV[4])
return tostring(slot)
`
  }),
  Settle: Object.freeze({
    numberOfKeys: 2,
    lua: `
if tonumber(redis.call('HGET', KEYS[1], 'generation') or '0') ~= tonumber(ARGV[1]) then return -1 end
local held = redis.call('ZREM', KEYS[2], ARGV[2])
if held == 1 and ARGV[3] == 'success' then return redis.call('HINCRBY', KEYS[1], 'successes', 1) end
return tonumber(redis.call('HGET', KEYS[1], 'successes') or '0')
`
  })
});

/** @param {any[]} reply */
function toRecord(reply) {
  return { state: reply[1], generation: reply[2], openUntil: reply[3], openMs: reply[4] };
}

/**
 * Circuit-breaker store in one Redis hash with Lua compare-and-set and expiring probe slots.
 * @param {{ client: any }} handle Redis handle from createRedisClient (role shared)
 * @param {{ key: string, ttlMs?: number }} options
 * @returns {import('./breaker.js').BreakerStore}
 */
function createRedisBreakerStore(handle, options) {
  const client = handle?.client;
  if (!client || typeof client.defineCommand !== 'function') throw new TypeError('Redis handle is required');
  if (!options || typeof options !== 'object') throw new TypeError('breaker store options are required');
  for (const name of Object.keys(options)) {
    if (name !== 'key' && name !== 'ttlMs') throw new TypeError(`unsupported breaker store option: ${name}`);
  }
  const key = checkKey(options.key);
  const ttlMs = options.ttlMs === undefined ? 86400000 : options.ttlMs;
  if (!Number.isSafeInteger(ttlMs) || ttlMs < 1000) throw new TypeError('ttlMs must be an integer of at least 1000');
  for (const [name, script] of Object.entries(SCRIPTS)) {
    const command = `${PREFIX}${name}`;
    if (typeof client[command] !== 'function') client.defineCommand(command, { lua: script.lua, numberOfKeys: script.numberOfKeys });
  }
  const probes = `${key}:probes`;
  return Object.freeze({
    async read() {
      const value = await client.hgetall(key);
      if (!value || value.state === undefined) return null;
      return { state: value.state, generation: Number(value.generation), openUntil: Number(value.openUntil), openMs: Number(value.openMs) };
    },
    /** @param {number} expectGeneration @param {import('./breaker.js').BreakerRecord} next */
    async transition(expectGeneration, next) {
      const reply = await client[`${PREFIX}Transition`](key, probes, expectGeneration, next.state, next.generation, next.openUntil, next.openMs, ttlMs);
      return { won: reply[0] === 1, record: toRecord(reply) };
    },
    /** @param {number} generation @param {number} max @param {number} probeTtlMs */
    async acquireProbe(generation, max, probeTtlMs) {
      return client[`${PREFIX}Probe`](key, probes, generation, max, probeTtlMs, ttlMs);
    },
    /** @param {number} generation @param {string} slot @param {'success'|'failure'|'ignore'} outcome */
    async settleProbe(generation, slot, outcome) {
      return client[`${PREFIX}Settle`](key, probes, generation, slot, outcome);
    }
  });
}

module.exports = { createRedisBreakerStore };
