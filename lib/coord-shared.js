'use strict';

const TAGGED_KEY = /^[^{}]*\{[^{}]+\}[^{}]*$/;
const TOKEN = /^[A-Za-z0-9._:-]{1,128}$/;
const MAX_DATA_BYTES = 512 * 1024;
const MAX_TIMESTAMP = 8640000000000000;

/** @param {unknown} key @returns {string} */
function checkKey(key) {
  if (typeof key !== 'string' || key.length > 512 || !TAGGED_KEY.test(key)) {
    throw new TypeError('key must contain exactly one non-empty hash tag');
  }
  return key;
}

/** @param {string} name @param {unknown} value @param {number} [max] @returns {number} */
function positive(name, value, max = Number.MAX_SAFE_INTEGER) {
  if (!Number.isSafeInteger(value) || /** @type {number} */ (value) < 1 || /** @type {number} */ (value) > max) {
    throw new TypeError(`${name} must be an integer from 1 to ${max}`);
  }
  return /** @type {number} */ (value);
}

/** @param {string} name @param {unknown} value @returns {number} */
function timestamp(name, value) {
  if (!Number.isSafeInteger(value) || /** @type {number} */ (value) < 0 || /** @type {number} */ (value) > MAX_TIMESTAMP) {
    throw new TypeError(`${name} must be a millisecond timestamp`);
  }
  return /** @type {number} */ (value);
}

/** @param {string} name @param {unknown} value @returns {string} */
function token(name, value) {
  if (typeof value !== 'string' || !TOKEN.test(value)) throw new TypeError(`${name} must match ${TOKEN}`);
  return value;
}

/** @param {unknown} options @param {string[]} allowed @param {string} label @returns {Record<string, any>} */
function plain(options, allowed, label) {
  if (options === undefined) return {};
  if (!options || typeof options !== 'object' || Array.isArray(options)) throw new TypeError(`${label} options must be an object`);
  for (const name of Object.keys(options)) {
    if (!allowed.includes(name)) throw new TypeError(`unsupported ${label} option: ${name}`);
  }
  return /** @type {Record<string, any>} */ (options);
}

/** @param {unknown} options */
function gcraOptions(options) {
  const value = plain(options, ['rate', 'periodMs', 'burst', 'cost'], 'gcra');
  const rate = positive('rate', value.rate);
  const periodMs = positive('periodMs', value.periodMs);
  const burst = value.burst === undefined ? rate : positive('burst', value.burst);
  const cost = value.cost === undefined ? 1 : positive('cost', value.cost);
  if (cost > burst) throw new TypeError('cost must not exceed burst');
  return { rate, periodMs, burst, cost };
}

/** @param {unknown} options */
function windowOptions(options) {
  const value = plain(options, ['windows', 'cost', 'consume'], 'windowLimit');
  if (!Array.isArray(value.windows) || value.windows.length < 1 || value.windows.length > 4) {
    throw new TypeError('windows must contain 1 to 4 entries');
  }
  const periods = new Set();
  const windows = value.windows.map((window) => {
    const item = plain(window, ['limit', 'periodMs'], 'window');
    const limit = positive('limit', item.limit, 1000);
    const periodMs = positive('periodMs', item.periodMs);
    if (periods.has(periodMs)) throw new TypeError('window periods must be distinct');
    periods.add(periodMs);
    return { limit, periodMs };
  });
  const cost = value.cost === undefined ? 1 : positive('cost', value.cost);
  if (cost > Math.min(...windows.map((window) => window.limit))) throw new TypeError('cost must not exceed the smallest limit');
  if (value.consume !== undefined && typeof value.consume !== 'boolean') throw new TypeError('consume must be a boolean');
  return { windows, cost, consume: value.consume !== false };
}

/** @param {unknown} options @param {'pendingTtlMs'|'doneTtlMs'|undefined} ttlName */
function claimOptions(options, ttlName) {
  const allowed = ttlName ? ['token', ttlName] : ['token'];
  const value = plain(options, allowed, 'claim');
  const result = { token: token('token', value.token), ttlMs: 0 };
  if (ttlName) result.ttlMs = positive(ttlName, value[ttlName]);
  return result;
}

/** @param {unknown} options */
function semaphoreOptions(options) {
  const value = plain(options, ['max', 'leaseMs'], 'semaphore');
  return { max: positive('max', value.max, 10000), leaseMs: positive('leaseMs', value.leaseMs) };
}

/** @param {unknown} options */
function queueOptions(options) {
  const value = plain(options, ['visibilityMs'], 'delayedQueue');
  return { visibilityMs: positive('visibilityMs', value.visibilityMs) };
}

/** @param {unknown} tags @returns {string[]} */
function tagList(tags) {
  if (tags === undefined) return [];
  if (!Array.isArray(tags) || tags.length > 32) throw new TypeError('tags must be an array of at most 32 tags');
  const unique = [...new Set(tags.map((tag) => token('tag', tag)))];
  return unique;
}

/** @param {unknown} id @param {unknown} dueAt @param {unknown} data @param {unknown} options */
function queueItem(id, dueAt, data, options) {
  const value = plain(options, ['onExists', 'tags', 'expiresAt'], 'add');
  if (typeof data !== 'string' || Buffer.byteLength(data) > MAX_DATA_BYTES) throw new TypeError('data must be a string of at most 512 KiB');
  const onExists = value.onExists === undefined ? 'keep' : value.onExists;
  if (onExists !== 'keep' && onExists !== 'replace') throw new TypeError('onExists must be keep or replace');
  return {
    id: token('id', id),
    dueAt: timestamp('dueAt', dueAt),
    data,
    onExists,
    tags: tagList(value.tags),
    expiresAt: value.expiresAt === undefined ? undefined : timestamp('expiresAt', value.expiresAt)
  };
}

/** @param {unknown} options */
function tickOptions(options) {
  const value = plain(options, ['scheduledAt', 'ttlMs', 'token'], 'tickLock');
  return { scheduledAt: timestamp('scheduledAt', value.scheduledAt), ttlMs: positive('ttlMs', value.ttlMs), token: token('token', value.token) };
}

/** @param {string} key */
function tagOf(key) {
  return /** @type {RegExpMatchArray} */ (key.match(/\{([^{}]+)\}/))[1];
}

/** @param {string} key @param {unknown} options */
function casOptions(key, options) {
  const value = plain(options, ['expectRev', 'set', 'unset', 'queue'], 'casHash');
  if (!Number.isSafeInteger(value.expectRev) || value.expectRev < 0) throw new TypeError('expectRev must be a non-negative integer');
  const set = value.set === undefined ? {} : value.set;
  if (!set || typeof set !== 'object' || Array.isArray(set)) throw new TypeError('set must be an object');
  for (const [field, fieldValue] of Object.entries(set)) {
    if (field === 'rev') throw new TypeError('rev is managed by casHash');
    token('field', field);
    if (typeof fieldValue !== 'string') throw new TypeError('hash values must be strings');
  }
  const unset = value.unset === undefined ? [] : value.unset;
  if (!Array.isArray(unset)) throw new TypeError('unset must be an array');
  for (const field of unset) {
    if (field === 'rev') throw new TypeError('rev is managed by casHash');
    token('field', field);
  }
  let queue;
  if (value.queue !== undefined) {
    const q = plain(value.queue, ['key', 'add', 'cancel', 'cancelTags'], 'queue');
    const queueKey = checkKey(q.key);
    if (tagOf(queueKey) !== tagOf(key)) throw new TypeError('queue key must use the same hash tag as the hash key');
    const add = q.add === undefined ? [] : q.add;
    const cancel = q.cancel === undefined ? [] : q.cancel;
    const cancelTags = q.cancelTags === undefined ? [] : q.cancelTags;
    if (!Array.isArray(add) || !Array.isArray(cancel) || !Array.isArray(cancelTags)) throw new TypeError('queue add, cancel and cancelTags must be arrays');
    queue = {
      key: queueKey,
      add: add.map((item) => {
        const entry = plain(item, ['id', 'dueAt', 'data', 'onExists', 'tags', 'expiresAt'], 'queue add');
        const { id, dueAt, data, ...rest } = entry;
        return queueItem(id, dueAt, data, rest);
      }),
      cancel: cancel.map((id) => token('id', id)),
      cancelTags: tagList(cancelTags)
    };
  }
  return { expectRev: value.expectRev, set: { ...set }, unset: [...unset], queue };
}

module.exports = {
  checkKey, positive, timestamp, token, gcraOptions, windowOptions, claimOptions, semaphoreOptions,
  queueOptions, queueItem, tagList, tickOptions, casOptions
};
