'use strict';

const shared = require('./coord-shared.js');

/** @param {number} [start] */
function createVirtualClock(start = 0) {
  let current = shared.timestamp('start', start);
  return Object.freeze({
    now: () => current,
    /** @param {number} ms */
    advance(ms) {
      if (!Number.isSafeInteger(ms) || ms < 0) throw new TypeError('ms must be a non-negative integer');
      current += ms;
      return current;
    },
    /** @param {number} ms */
    set(ms) {
      current = shared.timestamp('ms', ms);
      return current;
    }
  });
}

/** @param {Map<string, number>} set @param {number} max */
function due(set, max) {
  return [...set].filter(([, score]) => score <= max).sort((a, b) => a[1] - b[1] || (a[0] < b[0] ? -1 : 1));
}

/**
 * In-memory coord with the same API and results as `createCoord`, driven by a virtual clock.
 * @param {{ clock: { now(): number } }} options
 */
function createFakeCoord(options) {
  if (!options || !options.clock || typeof options.clock.now !== 'function') throw new TypeError('clock is required');
  const clock = options.clock;
  /** @type {Map<string, { value: any, expiresAt?: number }>} */
  const store = new Map();

  /** @param {string} key */
  function get(key) {
    const entry = store.get(key);
    if (entry && entry.expiresAt !== undefined && entry.expiresAt <= clock.now()) {
      store.delete(key);
      return undefined;
    }
    return entry;
  }
  /** @param {string} key @param {() => any} create */
  function persistent(key, create) {
    let entry = get(key);
    if (!entry) {
      entry = { value: create() };
      store.set(key, entry);
    }
    return entry.value;
  }

  /** @param {string} base */
  function queueState(base) {
    return persistent(`${base}:queue`, () => ({ due: new Map(), proc: new Map(), data: new Map(), meta: new Map(), tags: new Map(), seq: 0 }));
  }
  /** @param {any} q @param {string} id */
  function remove(q, id) {
    const meta = q.meta.get(id);
    if (!meta) return 0;
    for (const tag of meta.tags) {
      const ids = q.tags.get(tag);
      ids.delete(id);
      if (ids.size === 0) q.tags.delete(tag);
    }
    q.due.delete(id);
    q.proc.delete(id);
    q.data.delete(id);
    q.meta.delete(id);
    return 1;
  }
  /** @param {any} q @param {any} item @returns {'added'|'replaced'|'exists'} */
  function add(q, item) {
    const exists = q.meta.has(item.id);
    if (exists) {
      if (item.onExists === 'keep') return 'exists';
      remove(q, item.id);
    }
    q.meta.set(item.id, { tags: item.tags, attempts: 0, expiresAt: item.expiresAt, token: undefined });
    q.data.set(item.id, item.data);
    q.due.set(item.id, item.dueAt);
    for (const tag of item.tags) {
      if (!q.tags.has(tag)) q.tags.set(tag, new Set());
      q.tags.get(tag).add(item.id);
    }
    return exists ? 'replaced' : 'added';
  }
  /** @param {any} q @param {string} tag @param {number} batch */
  function cancelTag(q, tag, batch) {
    const ids = [...(q.tags.get(tag) || [])].slice(0, batch);
    for (const id of ids) remove(q, id);
    return ids.length;
  }

  return Object.freeze({
    /** @param {string} key @param {{ rate: number, periodMs: number, burst?: number, cost?: number }} options @returns {Promise<{ allowed: boolean, remaining: number, retryAfterMs: number, resetAfterMs: number }>} */
    async gcra(key, options) {
      shared.checkKey(key);
      const { rate, periodMs, burst, cost } = shared.gcraOptions(options);
      const now = clock.now();
      const step = periodMs / rate;
      const tau = step * burst;
      const tat = Math.max(get(key)?.value ?? 0, now);
      const newTat = tat + step * cost;
      const allowAt = newTat - tau;
      if (allowAt > now) {
        return { allowed: false, remaining: Math.floor((tau - (tat - now)) / step + 1e-9), retryAfterMs: Math.ceil(allowAt - now), resetAfterMs: Math.ceil(tat - now) };
      }
      const ttl = Math.max(1, Math.ceil(newTat - now));
      store.set(key, { value: newTat, expiresAt: now + ttl });
      return { allowed: true, remaining: Math.floor((tau - (newTat - now)) / step + 1e-9), retryAfterMs: 0, resetAfterMs: ttl };
    },

    /** @param {string} key @param {{ windows: Array<{ limit: number, periodMs: number }>, cost?: number, consume?: boolean }} options @returns {Promise<{ allowed: boolean, retryAfterMs: number, windows: Array<{ limit: number, periodMs: number, used: number }> }>} */
    async windowLimit(key, options) {
      shared.checkKey(key);
      const { windows, cost, consume } = shared.windowOptions(options);
      const now = clock.now();
      const maxPeriod = Math.max(...windows.map((window) => window.periodMs));
      /** @type {number[]} */
      const entries = (get(key)?.value ?? []).filter((/** @type {number} */ ts) => ts > now - maxPeriod);
      let allowed = true;
      let retryAfterMs = 0;
      const used = windows.map((window) => {
        const inside = entries.filter((ts) => ts > now - window.periodMs);
        if (inside.length + cost > window.limit) {
          allowed = false;
          retryAfterMs = Math.max(retryAfterMs, inside[inside.length + cost - window.limit - 1] + window.periodMs - now);
        }
        return inside.length;
      });
      if (allowed && consume) {
        for (let index = 0; index < cost; index += 1) entries.push(now);
        store.set(key, { value: entries, expiresAt: now + maxPeriod });
      }
      return {
        allowed,
        retryAfterMs,
        windows: windows.map((window, index) => ({ limit: window.limit, periodMs: window.periodMs, used: used[index] + (allowed && consume ? cost : 0) }))
      };
    },

    /** @param {string} key @param {{ token: string, pendingTtlMs: number }} options @returns {Promise<{ state: 'new'|'inFlight'|'done' }>} */
    async claim(key, options) {
      shared.checkKey(key);
      const { token, ttlMs } = shared.claimOptions(options, 'pendingTtlMs');
      const value = get(key)?.value;
      if (value === undefined || value === `p:${token}`) {
        store.set(key, { value: `p:${token}`, expiresAt: clock.now() + ttlMs });
        return { state: 'new' };
      }
      return { state: value.startsWith('d:') ? 'done' : 'inFlight' };
    },

    /** @param {string} key @param {{ token: string, doneTtlMs: number }} options @returns {Promise<boolean>} */
    async commit(key, options) {
      shared.checkKey(key);
      const { token, ttlMs } = shared.claimOptions(options, 'doneTtlMs');
      const value = get(key)?.value;
      if (value === `p:${token}`) {
        store.set(key, { value: `d:${token}`, expiresAt: clock.now() + ttlMs });
        return true;
      }
      return value === `d:${token}`;
    },

    /** @param {string} key @param {{ token: string }} options @returns {Promise<boolean>} */
    async release(key, options) {
      shared.checkKey(key);
      const { token } = shared.claimOptions(options, undefined);
      if (get(key)?.value !== `p:${token}`) return false;
      store.delete(key);
      return true;
    },

    /** @param {string} key @param {{ max: number, leaseMs: number }} options */
    semaphore(key, options) {
      shared.checkKey(key);
      const { max, leaseMs } = shared.semaphoreOptions(options);
      const state = () => {
        const value = persistent(`${key}:semaphore`, () => ({ holders: new Map(), fence: 0 }));
        for (const [holder, lease] of value.holders) if (lease.expiresAt <= clock.now()) value.holders.delete(holder);
        return value;
      };
      return Object.freeze({
        /** @param {string} holder @returns {Promise<{ acquired: boolean, fence: number|null, holders: number }>} */
        async acquire(holder) {
          shared.token('token', holder);
          const value = state();
          const held = value.holders.get(holder);
          if (held) {
            held.expiresAt = clock.now() + leaseMs;
            return { acquired: true, fence: held.fence, holders: value.holders.size };
          }
          if (value.holders.size >= max) return { acquired: false, fence: null, holders: value.holders.size };
          value.fence += 1;
          value.holders.set(holder, { expiresAt: clock.now() + leaseMs, fence: value.fence });
          return { acquired: true, fence: value.fence, holders: value.holders.size };
        },
        /** @param {string} holder @returns {Promise<boolean>} */
        async renew(holder) {
          shared.token('token', holder);
          const held = state().holders.get(holder);
          if (!held) return false;
          held.expiresAt = clock.now() + leaseMs;
          return true;
        },
        /** @param {string} holder @returns {Promise<boolean>} */
        async release(holder) {
          shared.token('token', holder);
          return state().holders.delete(holder);
        },
        /** @returns {Promise<number>} */
        async count() {
          return state().holders.size;
        }
      });
    },

    /** @param {string} key @param {{ visibilityMs: number }} options */
    delayedQueue(key, options) {
      shared.checkKey(key);
      const { visibilityMs } = shared.queueOptions(options);
      /** @param {string} id @param {string} token */
      const owned = (id, token) => {
        const q = queueState(key);
        const meta = q.meta.get(id);
        return meta && meta.token === token && q.proc.has(id) ? { q, meta } : undefined;
      };
      return Object.freeze({
        /**
         * @param {string} id @param {number} dueAt @param {string} data
         * @param {{ onExists?: 'keep'|'replace', tags?: string[], expiresAt?: number }} [addOptions]
         * @returns {Promise<'added'|'replaced'|'exists'>}
         */
        async add(id, dueAt, data, addOptions) {
          return add(queueState(key), shared.queueItem(id, dueAt, data, addOptions));
        },
        /** @param {string} id @returns {Promise<boolean>} */
        async cancel(id) {
          return remove(queueState(key), shared.token('id', id)) === 1;
        },
        /** @param {string} tag @param {{ batch?: number }} [cancelOptions] @returns {Promise<{ removed: number, more: boolean }>} */
        async cancelByTag(tag, cancelOptions) {
          const value = cancelOptions === undefined ? {} : cancelOptions;
          const batch = value.batch === undefined ? 100 : shared.positive('batch', value.batch, 1000);
          shared.token('tag', tag);
          const q = queueState(key);
          const removed = cancelTag(q, tag, batch);
          return { removed, more: q.tags.has(tag) };
        },
        /** @param {number} n @returns {Promise<Array<{ id: string, data: string, token: string, attempts: number, dueAt: number }>>} */
        async claim(n) {
          shared.positive('n', n, 1000);
          const q = queueState(key);
          const now = clock.now();
          for (const [id] of due(q.proc, now)) {
            q.meta.get(id).token = undefined;
            q.proc.delete(id);
            q.due.set(id, now);
          }
          const out = [];
          for (const [id, dueAt] of due(q.due, now)) {
            if (out.length >= n) break;
            const meta = q.meta.get(id);
            if (meta.expiresAt !== undefined && meta.expiresAt <= now) {
              remove(q, id);
              continue;
            }
            q.seq += 1;
            meta.token = String(q.seq);
            meta.attempts += 1;
            q.due.delete(id);
            q.proc.set(id, now + visibilityMs);
            out.push({ id, data: q.data.get(id), token: meta.token, attempts: meta.attempts, dueAt });
          }
          return out;
        },
        /** @param {string} id @param {string} token @returns {Promise<boolean>} */
        async ack(id, token) {
          const entry = owned(shared.token('id', id), shared.token('token', token));
          return entry ? remove(entry.q, id) === 1 : false;
        },
        /** @param {string} id @param {string} token @param {number} retryAt @returns {Promise<boolean>} */
        async nack(id, token, retryAt) {
          const entry = owned(shared.token('id', id), shared.token('token', token));
          shared.timestamp('retryAt', retryAt);
          if (!entry) return false;
          entry.meta.token = undefined;
          entry.q.proc.delete(id);
          entry.q.due.set(id, retryAt);
          return true;
        },
        /** @param {string} id @param {string} token @param {number} ms @returns {Promise<boolean>} */
        async extend(id, token, ms) {
          const entry = owned(shared.token('id', id), shared.token('token', token));
          shared.positive('ms', ms);
          if (!entry) return false;
          entry.q.proc.set(id, clock.now() + ms);
          return true;
        },
        /** @returns {Promise<{ scheduled: number, ready: number, processing: number }>} */
        async stats() {
          const q = queueState(key);
          return { scheduled: q.due.size, ready: due(q.due, clock.now()).length, processing: q.proc.size };
        }
      });
    },

    /** @param {string} key @param {{ scheduledAt: number, ttlMs: number, token: string }} options @returns {Promise<boolean>} */
    async tickLock(key, options) {
      shared.checkKey(key);
      const { scheduledAt, ttlMs, token } = shared.tickOptions(options);
      const tick = `${key}:${scheduledAt}`;
      if (get(tick)) return false;
      store.set(tick, { value: token, expiresAt: clock.now() + ttlMs });
      return true;
    },

    /** @param {string} key @returns {Promise<{ rev: number, fields: Record<string, string> }>} */
    async readHash(key) {
      shared.checkKey(key);
      const { rev, ...fields } = Object.fromEntries(get(`${key}:hash`)?.value ?? []);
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
      const hash = persistent(`${key}:hash`, () => new Map());
      const current = Number(hash.get('rev') ?? 0);
      if (current !== op.expectRev) return { ok: false, rev: current };
      for (const [field, value] of Object.entries(op.set)) hash.set(field, value);
      for (const field of op.unset) hash.delete(field);
      hash.set('rev', String(current + 1));
      if (op.queue) {
        const q = queueState(op.queue.key);
        for (const tag of op.queue.cancelTags) cancelTag(q, tag, Infinity);
        for (const id of op.queue.cancel) remove(q, id);
        for (const item of op.queue.add) add(q, item);
      }
      return { ok: true, rev: current + 1 };
    }
  });
}

module.exports = { createVirtualClock, createFakeCoord };
