'use strict';

const shared = require('./coord-shared.js');

const PREFIX = 'redkernCoord1';

const NOW_MS = `
local function now_ms()
  local t = redis.call('TIME')
  return tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
end
`;

/** @type {string} */
const QUEUE_LIB = `
local function q_remove(base, id)
  local meta = redis.call('HGET', base .. ':meta', id)
  if not meta then return 0 end
  local m = cjson.decode(meta)
  for _, tag in ipairs(m.tags) do redis.call('SREM', base .. ':tag:' .. tag, id) end
  redis.call('ZREM', base .. ':due', id)
  redis.call('ZREM', base .. ':proc', id)
  redis.call('HDEL', base .. ':data', id)
  redis.call('HDEL', base .. ':meta', id)
  return 1
end

local function q_add(base, item)
  local exists = redis.call('HEXISTS', base .. ':meta', item.id) == 1
  if exists then
    if item.onExists == 'keep' then return 'exists' end
    q_remove(base, item.id)
  end
  local m = { tags = item.tags, attempts = 0 }
  if item.expiresAt then m.expiresAt = item.expiresAt end
  redis.call('HSET', base .. ':meta', item.id, cjson.encode(m))
  redis.call('HSET', base .. ':data', item.id, item.data)
  redis.call('ZADD', base .. ':due', item.dueAt, item.id)
  for _, tag in ipairs(item.tags) do redis.call('SADD', base .. ':tag:' .. tag, item.id) end
  if exists then return 'replaced' end
  return 'added'
end

local function q_cancel_tag(base, tag, batch)
  local key = base .. ':tag:' .. tag
  local ids
  if batch then ids = redis.call('SRANDMEMBER', key, batch) else ids = redis.call('SMEMBERS', key) end
  for _, id in ipairs(ids) do
    if q_remove(base, id) == 0 then redis.call('SREM', key, id) end
  end
  return #ids
end

local function q_valid_types(base)
  local keys = {{':meta', 'hash'}, {':data', 'hash'}, {':due', 'zset'}, {':proc', 'zset'}, {':seq', 'string'}}
  for _, item in ipairs(keys) do
    local kind = redis.call('TYPE', base .. item[1]).ok
    if kind ~= 'none' and kind ~= item[2] then return false end
  end
  return true
end

local function q_exists(base, id)
  return redis.call('HEXISTS', base .. ':meta', id) == 1
end

local function q_put_untagged(base, id, data, due, attempts)
  if q_exists(base, id) then return false end
  redis.call('HSET', base .. ':meta', id, cjson.encode({tags = {}, attempts = attempts}))
  redis.call('HSET', base .. ':data', id, data)
  redis.call('ZADD', base .. ':due', due, id)
  return true
end

local function q_claimed(base, id, token)
  local meta = redis.call('HGET', base .. ':meta', id)
  if not meta then return nil end
  local m = cjson.decode(meta)
  if m.token ~= token or not redis.call('ZSCORE', base .. ':proc', id) then return nil end
  return {
    data = redis.call('HGET', base .. ':data', id), attempts = m.attempts,
    untagged = type(m.tags) == 'table' and next(m.tags) == nil
  }
end

local function q_clear_untagged(base)
  return redis.call('DEL', base .. ':due', base .. ':proc', base .. ':data', base .. ':meta')
end

local function q_claim(base, n, visibility, now)
  local expired = redis.call('ZRANGEBYSCORE', base .. ':proc', '-inf', now)
  for _, id in ipairs(expired) do
    local m = cjson.decode(redis.call('HGET', base .. ':meta', id))
    m.token = nil
    redis.call('HSET', base .. ':meta', id, cjson.encode(m))
    redis.call('ZREM', base .. ':proc', id)
    redis.call('ZADD', base .. ':due', now, id)
  end
  local out = {}
  while #out < n do
    local ids = redis.call('ZRANGEBYSCORE', base .. ':due', '-inf', now, 'WITHSCORES', 'LIMIT', 0, n - #out)
    if #ids == 0 then break end
    for i = 1, #ids, 2 do
      local id = ids[i]
      local m = cjson.decode(redis.call('HGET', base .. ':meta', id))
      if m.expiresAt and m.expiresAt <= now then
        q_remove(base, id)
      else
        local token = tostring(redis.call('INCR', base .. ':seq'))
        m.token = token
        m.attempts = m.attempts + 1
        redis.call('HSET', base .. ':meta', id, cjson.encode(m))
        redis.call('ZREM', base .. ':due', id)
        redis.call('ZADD', base .. ':proc', now + visibility, id)
        out[#out + 1] = { id, redis.call('HGET', base .. ':data', id), token, m.attempts, ids[i + 1] }
      end
    end
  end
  return out
end
`;

const SCRIPTS = Object.freeze({
  Gcra: Object.freeze({
    numberOfKeys: 1,
    lua: `
local t = redis.call('TIME')
local now = tonumber(t[1]) * 1000 + tonumber(t[2]) / 1000
local rate, period, burst, cost = tonumber(ARGV[1]), tonumber(ARGV[2]), tonumber(ARGV[3]), tonumber(ARGV[4])
local step = period / rate
local tau = step * burst
local tat = tonumber(redis.call('GET', KEYS[1]) or '0')
if tat < now then tat = now end
local new_tat = tat + step * cost
local allow_at = new_tat - tau
if allow_at > now then
  return { 0, math.floor((tau - (tat - now)) / step + 1e-9), math.ceil(allow_at - now), math.ceil(tat - now) }
end
local ttl = math.max(1, math.ceil(new_tat - now))
redis.call('SET', KEYS[1], string.format('%.3f', new_tat), 'PX', ttl)
return { 1, math.floor((tau - (new_tat - now)) / step + 1e-9), 0, ttl }
`
  }),
  Window: Object.freeze({
    numberOfKeys: 1,
    lua: `${NOW_MS}
local now = now_ms()
local cost = tonumber(ARGV[1])
local consume = ARGV[2] == '1'
local n = (#ARGV - 2) / 2
local max_period = 0
for i = 1, n do
  local p = tonumber(ARGV[2 + i * 2])
  if p > max_period then max_period = p end
end
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', now - max_period)
local used = {}
local allowed = 1
local retry = 0
for i = 1, n do
  local limit = tonumber(ARGV[1 + i * 2])
  local p = tonumber(ARGV[2 + i * 2])
  local u = redis.call('ZCOUNT', KEYS[1], '(' .. (now - p), '+inf')
  used[i] = u
  if u + cost > limit then
    allowed = 0
    local entry = redis.call('ZRANGEBYSCORE', KEYS[1], '(' .. (now - p), '+inf', 'WITHSCORES', 'LIMIT', u + cost - limit - 1, 1)
    local wait = tonumber(entry[2]) + p - now
    if wait > retry then retry = wait end
  end
end
if allowed == 1 and consume then
  local seq = redis.call('INCRBY', KEYS[1] .. ':seq', cost)
  for c = 1, cost do redis.call('ZADD', KEYS[1], now, tostring(seq - cost + c)) end
  redis.call('PEXPIRE', KEYS[1], max_period)
  redis.call('PEXPIRE', KEYS[1] .. ':seq', max_period)
  for i = 1, n do used[i] = used[i] + cost end
end
local out = { allowed, retry }
for i = 1, n do out[#out + 1] = used[i] end
return out
`
  }),
  Claim: Object.freeze({
    numberOfKeys: 1,
    lua: `
local v = redis.call('GET', KEYS[1])
local op, token = ARGV[1], ARGV[2]
if op == 'claim' then
  if not v then
    redis.call('SET', KEYS[1], 'p:' .. token, 'PX', ARGV[3])
    return 'new'
  end
  if v == 'p:' .. token then
    redis.call('PEXPIRE', KEYS[1], ARGV[3])
    return 'new'
  end
  if string.sub(v, 1, 2) == 'd:' then return 'done' end
  return 'inFlight'
end
if op == 'commit' then
  if v == 'p:' .. token then
    redis.call('SET', KEYS[1], 'd:' .. token, 'PX', ARGV[3])
    return 1
  end
  if v == 'd:' .. token then return 1 end
  return 0
end
if v == 'p:' .. token then
  redis.call('DEL', KEYS[1])
  return 1
end
return 0
`
  }),
  Semaphore: Object.freeze({
    numberOfKeys: 1,
    lua: `${NOW_MS}
local now = now_ms()
local holders = KEYS[1]
local fences = KEYS[1] .. ':tokens'
local expired = redis.call('ZRANGEBYSCORE', holders, '-inf', now)
for _, id in ipairs(expired) do
  redis.call('ZREM', holders, id)
  redis.call('HDEL', fences, id)
end
local op, token = ARGV[1], ARGV[2]
if op == 'count' then return redis.call('ZCARD', holders) end
local function touch()
  local top = redis.call('ZRANGE', holders, -1, -1, 'WITHSCORES')
  if top[2] then
    local ttl = math.max(1, math.ceil(tonumber(top[2]) - now))
    redis.call('PEXPIRE', holders, ttl)
    redis.call('PEXPIRE', fences, ttl)
  end
end
if op == 'release' then
  local removed = redis.call('ZREM', holders, token)
  redis.call('HDEL', fences, token)
  touch()
  return removed
end
local lease = tonumber(ARGV[4])
local held = redis.call('ZSCORE', holders, token)
if op == 'renew' then
  if not held then return 0 end
  redis.call('ZADD', holders, now + lease, token)
  touch()
  return 1
end
if held then
  redis.call('ZADD', holders, now + lease, token)
  touch()
  return { 1, tonumber(redis.call('HGET', fences, token)), redis.call('ZCARD', holders) }
end
local count = redis.call('ZCARD', holders)
if count >= tonumber(ARGV[3]) then return { 0, 0, count } end
local fence = redis.call('INCR', holders .. ':fence')
redis.call('ZADD', holders, now + lease, token)
redis.call('HSET', fences, token, fence)
touch()
return { 1, fence, count + 1 }
`
  }),
  Queue: Object.freeze({
    numberOfKeys: 1,
    lua: `${NOW_MS}${QUEUE_LIB}
local base = KEYS[1]
local op = ARGV[1]
if op == 'add' then return q_add(base, cjson.decode(ARGV[2])) end
if op == 'cancel' then return q_remove(base, ARGV[2]) end
if op == 'cancelTag' then
  local removed = q_cancel_tag(base, ARGV[2], tonumber(ARGV[3]))
  return { removed, redis.call('SCARD', base .. ':tag:' .. ARGV[2]) }
end
local now = now_ms()
if op == 'stats' then
  return { redis.call('ZCARD', base .. ':due'), redis.call('ZCOUNT', base .. ':due', '-inf', now), redis.call('ZCARD', base .. ':proc') }
end
if op == 'claim' then
  return q_claim(base, tonumber(ARGV[2]), tonumber(ARGV[3]), now)
end
local id, token = ARGV[2], ARGV[3]
local meta = redis.call('HGET', base .. ':meta', id)
if not meta then return 0 end
local m = cjson.decode(meta)
if m.token ~= token or not redis.call('ZSCORE', base .. ':proc', id) then return 0 end
if op == 'ack' then return q_remove(base, id) end
if op == 'nack' then
  m.token = nil
  redis.call('HSET', base .. ':meta', id, cjson.encode(m))
  redis.call('ZREM', base .. ':proc', id)
  redis.call('ZADD', base .. ':due', tonumber(ARGV[4]), id)
  return 1
end
redis.call('ZADD', base .. ':proc', now + tonumber(ARGV[4]), id)
return 1
`
  }),
  Cas: Object.freeze({
    numberOfKeys: 2,
    lua: `${QUEUE_LIB}
local current = tonumber(redis.call('HGET', KEYS[1], 'rev') or '0')
if current ~= tonumber(ARGV[1]) then return { 0, current } end
local op = cjson.decode(ARGV[2])
for field, value in pairs(op.set) do redis.call('HSET', KEYS[1], field, value) end
for _, field in ipairs(op.unset) do redis.call('HDEL', KEYS[1], field) end
redis.call('HSET', KEYS[1], 'rev', current + 1)
if op.queue then
  for _, tag in ipairs(op.queue.cancelTags) do q_cancel_tag(KEYS[2], tag, nil) end
  for _, id in ipairs(op.queue.cancel) do q_remove(KEYS[2], id) end
  for _, item in ipairs(op.queue.add) do q_add(KEYS[2], item) end
end
return { 1, current + 1 }
`
  })
});

/** @param {any} item */
function luaItem(item) {
  const value = { id: item.id, dueAt: item.dueAt, data: item.data, onExists: item.onExists, tags: item.tags };
  if (item.expiresAt !== undefined) value.expiresAt = item.expiresAt;
  return value;
}

/**
 * @param {any} client ioredis client or cluster with the shared role
 */
function createCoord(client) {
  if (!client || typeof client.defineCommand !== 'function') throw new TypeError('ioredis client is required');
  for (const [name, script] of Object.entries(SCRIPTS)) {
    const command = `${PREFIX}${name}`;
    if (typeof client[command] !== 'function') client.defineCommand(command, { lua: script.lua, numberOfKeys: script.numberOfKeys });
  }
  /** @param {string} name @param {...any} args @returns {Promise<any>} */
  const call = (name, ...args) => client[`${PREFIX}${name}`](...args);

  return Object.freeze({
    /** @param {string} key @param {{ rate: number, periodMs: number, burst?: number, cost?: number }} options @returns {Promise<{ allowed: boolean, remaining: number, retryAfterMs: number, resetAfterMs: number }>} */
    async gcra(key, options) {
      shared.checkKey(key);
      const { rate, periodMs, burst, cost } = shared.gcraOptions(options);
      const [allowed, remaining, retryAfterMs, resetAfterMs] = await call('Gcra', key, rate, periodMs, burst, cost);
      return { allowed: allowed === 1, remaining, retryAfterMs, resetAfterMs };
    },

    /** @param {string} key @param {{ windows: Array<{ limit: number, periodMs: number }>, cost?: number, consume?: boolean }} options @returns {Promise<{ allowed: boolean, retryAfterMs: number, windows: Array<{ limit: number, periodMs: number, used: number }> }>} */
    async windowLimit(key, options) {
      shared.checkKey(key);
      const { windows, cost, consume } = shared.windowOptions(options);
      const args = windows.flatMap((window) => [window.limit, window.periodMs]);
      const [allowed, retryAfterMs, ...used] = await call('Window', key, cost, consume ? 1 : 0, ...args);
      return {
        allowed: allowed === 1,
        retryAfterMs,
        windows: windows.map((window, index) => ({ limit: window.limit, periodMs: window.periodMs, used: used[index] }))
      };
    },

    /** @param {string} key @param {{ token: string, pendingTtlMs: number }} options @returns {Promise<{ state: 'new'|'inFlight'|'done' }>} */
    async claim(key, options) {
      shared.checkKey(key);
      const { token, ttlMs } = shared.claimOptions(options, 'pendingTtlMs');
      return { state: await call('Claim', key, 'claim', token, ttlMs) };
    },

    /** @param {string} key @param {{ token: string, doneTtlMs: number }} options @returns {Promise<boolean>} */
    async commit(key, options) {
      shared.checkKey(key);
      const { token, ttlMs } = shared.claimOptions(options, 'doneTtlMs');
      return await call('Claim', key, 'commit', token, ttlMs) === 1;
    },

    /** @param {string} key @param {{ token: string }} options @returns {Promise<boolean>} */
    async release(key, options) {
      shared.checkKey(key);
      const { token } = shared.claimOptions(options, undefined);
      return await call('Claim', key, 'release', token, 0) === 1;
    },

    /** @param {string} key @param {{ max: number, leaseMs: number }} options */
    semaphore(key, options) {
      shared.checkKey(key);
      const { max, leaseMs } = shared.semaphoreOptions(options);
      return Object.freeze({
        /** @param {string} holder @returns {Promise<{ acquired: boolean, fence: number|null, holders: number }>} */
        async acquire(holder) {
          const [acquired, fence, holders] = await call('Semaphore', key, 'acquire', shared.token('token', holder), max, leaseMs);
          return { acquired: acquired === 1, fence: acquired === 1 ? fence : null, holders };
        },
        /** @param {string} holder @returns {Promise<boolean>} */
        async renew(holder) {
          return await call('Semaphore', key, 'renew', shared.token('token', holder), max, leaseMs) === 1;
        },
        /** @param {string} holder @returns {Promise<boolean>} */
        async release(holder) {
          return await call('Semaphore', key, 'release', shared.token('token', holder), max, leaseMs) === 1;
        },
        /** @returns {Promise<number>} */
        async count() {
          return call('Semaphore', key, 'count', '', max, leaseMs);
        }
      });
    },

    /** @param {string} key @param {{ visibilityMs: number }} options */
    delayedQueue(key, options) {
      shared.checkKey(key);
      const { visibilityMs } = shared.queueOptions(options);
      return Object.freeze({
        /**
         * @param {string} id @param {number} dueAt @param {string} data
         * @param {{ onExists?: 'keep'|'replace', tags?: string[], expiresAt?: number }} [addOptions]
         * @returns {Promise<'added'|'replaced'|'exists'>}
         */
        async add(id, dueAt, data, addOptions) {
          const item = shared.queueItem(id, dueAt, data, addOptions);
          return call('Queue', key, 'add', JSON.stringify(luaItem(item)));
        },
        /** @param {string} id @returns {Promise<boolean>} */
        async cancel(id) {
          return await call('Queue', key, 'cancel', shared.token('id', id)) === 1;
        },
        /** @param {string} tag @param {{ batch?: number }} [cancelOptions] @returns {Promise<{ removed: number, more: boolean }>} */
        async cancelByTag(tag, cancelOptions) {
          const value = cancelOptions === undefined ? {} : cancelOptions;
          const batch = value.batch === undefined ? 100 : shared.positive('batch', value.batch, 1000);
          const [removed, left] = await call('Queue', key, 'cancelTag', shared.token('tag', tag), batch);
          return { removed, more: left > 0 };
        },
        /** @param {number} n @returns {Promise<Array<{ id: string, data: string, token: string, attempts: number, dueAt: number }>>} */
        async claim(n) {
          const rows = await call('Queue', key, 'claim', shared.positive('n', n, 1000), visibilityMs);
          return rows.map(([id, data, token, attempts, dueAt]) => ({ id, data, token, attempts, dueAt: Number(dueAt) }));
        },
        /** @param {string} id @param {string} token @returns {Promise<boolean>} */
        async ack(id, token) {
          return await call('Queue', key, 'ack', shared.token('id', id), shared.token('token', token)) === 1;
        },
        /** @param {string} id @param {string} token @param {number} retryAt @returns {Promise<boolean>} */
        async nack(id, token, retryAt) {
          return await call('Queue', key, 'nack', shared.token('id', id), shared.token('token', token), shared.timestamp('retryAt', retryAt)) === 1;
        },
        /** @param {string} id @param {string} token @param {number} ms @returns {Promise<boolean>} */
        async extend(id, token, ms) {
          return await call('Queue', key, 'extend', shared.token('id', id), shared.token('token', token), shared.positive('ms', ms)) === 1;
        },
        /** @returns {Promise<{ scheduled: number, ready: number, processing: number }>} */
        async stats() {
          const [scheduled, ready, processing] = await call('Queue', key, 'stats');
          return { scheduled, ready, processing };
        }
      });
    },

    /** @param {string} key @param {{ scheduledAt: number, ttlMs: number, token: string }} options @returns {Promise<boolean>} */
    async tickLock(key, options) {
      shared.checkKey(key);
      const { scheduledAt, ttlMs, token } = shared.tickOptions(options);
      return await client.set(`${key}:${scheduledAt}`, token, 'PX', ttlMs, 'NX') === 'OK';
    },

    /** @param {string} key @returns {Promise<{ rev: number, fields: Record<string, string> }>} */
    async readHash(key) {
      shared.checkKey(key);
      const { rev, ...fields } = await client.hgetall(key);
      return { rev: Number(rev || 0), fields };
    },

    /**
     * @param {string} key
     * @param {{ expectRev: number, set?: Record<string, string>, unset?: string[], queue?: { key: string, add?: Array<{ id: string, dueAt: number, data: string, onExists?: 'keep'|'replace', tags?: string[], expiresAt?: number }>, cancel?: string[], cancelTags?: string[] } }} options
     * @returns {Promise<{ ok: boolean, rev: number }>}
     */
    async casHash(key, options) {
      shared.checkKey(key);
      const op = shared.casOptions(key, options);
      const payload = { set: op.set, unset: op.unset };
      if (op.queue) payload.queue = { cancelTags: op.queue.cancelTags, cancel: op.queue.cancel, add: op.queue.add.map(luaItem) };
      const [ok, rev] = await call('Cas', key, op.queue ? op.queue.key : key, op.expectRev, JSON.stringify(payload));
      return { ok: ok === 1, rev };
    }
  });
}

module.exports = { createCoord, queueScriptLibrary: QUEUE_LIB };
