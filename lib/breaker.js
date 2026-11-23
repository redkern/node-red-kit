'use strict';

const NAME = /^[A-Za-z0-9._:-]{1,64}$/;
const STATES = Object.freeze(['closed', 'open', 'halfOpen']);
const BUCKETS = 10;

/** @type {Readonly<Record<string, Readonly<{ fallback: number, min: number, max?: number }>>>} */
const NUMERIC = Object.freeze({
  failureRate: Object.freeze({ fallback: 50, min: 1, max: 100 }),
  minRequests: Object.freeze({ fallback: 20, min: 1 }),
  windowMs: Object.freeze({ fallback: 30000, min: BUCKETS }),
  consecutiveFailures: Object.freeze({ fallback: 10, min: 0 }),
  openMs: Object.freeze({ fallback: 30000, min: 1 }),
  maxOpenMs: Object.freeze({ fallback: 300000, min: 1 }),
  halfOpenProbes: Object.freeze({ fallback: 1, min: 1 }),
  closeAfterSuccesses: Object.freeze({ fallback: 2, min: 1 }),
  probeTimeoutMs: Object.freeze({ fallback: 60000, min: 1 }),
  stateCacheMs: Object.freeze({ fallback: 1000, min: 0 })
});
const OPTIONS = Object.freeze(['name', 'store', 'isFailure', 'onStateChange', 'logger', 'now', ...Object.keys(NUMERIC)]);
const STORE_METHODS = Object.freeze(['read', 'transition', 'acquireProbe', 'settleProbe']);

/**
 * @typedef {{ state: 'closed'|'open'|'halfOpen', generation: number, openUntil: number, openMs: number }} BreakerRecord
 * @typedef {{
 *   read(): Promise<BreakerRecord|null>,
 *   transition(expectGeneration: number, next: BreakerRecord): Promise<{ won: boolean, record: BreakerRecord|null }>,
 *   acquireProbe(generation: number, max: number, ttlMs: number, now: number): Promise<string|null>,
 *   settleProbe(generation: number, slot: string, outcome: 'success'|'failure'|'ignore'): Promise<number>
 * }} BreakerStore
 * @typedef {{ name: string, from: string, to: string, reason: string, openUntil: number, generation: number }} BreakerChange
 * @typedef {{ allowed: true, state: 'closed'|'halfOpen', success(): Promise<void>, failure(error?: unknown): Promise<void>, ignore(): Promise<void> }} BreakerPermit
 * @typedef {{ allowed: false, state: 'open'|'halfOpen', retryAfterMs: number, openUntil: number }} BreakerDenied
 */

/** @param {string} message @param {string} code */
function breakerError(message, code) {
  return Object.assign(new Error(message), { code });
}

/** @param {any} options */
function validate(options) {
  if (!options || typeof options !== 'object' || Array.isArray(options)) throw new TypeError('breaker options are required');
  for (const key of Object.keys(options)) {
    if (!OPTIONS.includes(key)) throw new TypeError(`unsupported breaker option: ${key}`);
  }
  if (typeof options.name !== 'string' || !NAME.test(options.name)) throw new TypeError(`breaker name must match ${NAME}`);
  if (!options.store || STORE_METHODS.some((method) => typeof options.store[method] !== 'function')) {
    throw new TypeError('breaker store must implement read, transition, acquireProbe, and settleProbe');
  }
  if (typeof options.isFailure !== 'function') throw new TypeError('isFailure is required');
  for (const key of ['onStateChange', 'now']) {
    if (options[key] !== undefined && typeof options[key] !== 'function') throw new TypeError(`${key} must be a function`);
  }
  if (options.logger !== undefined && (!options.logger || typeof options.logger.warn !== 'function')) throw new TypeError('logger must provide warn');
  /** @type {Record<string, number>} */
  const values = {};
  for (const [key, rule] of Object.entries(NUMERIC)) {
    const value = options[key] === undefined ? rule.fallback : options[key];
    if (!Number.isSafeInteger(value) || value < rule.min || (rule.max !== undefined && value > rule.max)) {
      throw new TypeError(`${key} must be an integer${rule.max === undefined ? ` of at least ${rule.min}` : ` from ${rule.min} to ${rule.max}`}`);
    }
    values[key] = value;
  }
  if (values.openMs > values.maxOpenMs) throw new TypeError('openMs must not exceed maxOpenMs');
  return values;
}

/**
 * @param {{ name: string, store: BreakerStore, isFailure: (error: unknown) => boolean, failureRate?: number, minRequests?: number,
 *   windowMs?: number, consecutiveFailures?: number, openMs?: number, maxOpenMs?: number, halfOpenProbes?: number,
 *   closeAfterSuccesses?: number, probeTimeoutMs?: number, stateCacheMs?: number, onStateChange?: (change: BreakerChange) => void,
 *   logger?: { warn: Function }, now?: () => number }} options
 */
function createBreaker(options) {
  const config = validate(options);
  const { name, store, isFailure, onStateChange, logger } = options;
  const now = options.now || Date.now;
  const bucketMs = Math.ceil(config.windowMs / BUCKETS);
  /** @type {BreakerRecord} */
  let local = { state: 'closed', generation: 0, openUntil: 0, openMs: config.openMs };
  let cachedAt = -Infinity;
  /** @type {Map<number, { requests: number, failures: number }>} */
  let buckets = new Map();
  let consecutive = 0;
  let localProbes = 0;
  let localSuccesses = 0;
  let localSlot = 0;
  let isClosed = false;
  /** @type {Promise<boolean>|undefined} */
  let pending;
  const logged = new Set();

  /** @param {string} message @param {Record<string, unknown>} fields */
  function warn(message, fields) {
    if (logger) logger.warn(`[breaker ${name}] ${message}`, fields);
  }

  /** @param {unknown} error */
  function storeFailed(error) {
    const code = typeof (/** @type {any} */ (error)?.code) === 'string' ? /** @type {any} */ (error).code : 'STORE_ERROR';
    if (!logged.has(code)) {
      logged.add(code);
      warn('store unavailable, using process-local state', { code });
    }
  }

  function storeRecovered() {
    logged.clear();
  }

  /** @param {BreakerRecord|null} record */
  function adopt(record) {
    const next = record || { state: 'closed', generation: 0, openUntil: 0, openMs: config.openMs };
    if (next.generation !== local.generation) {
      buckets = new Map();
      consecutive = 0;
      localProbes = 0;
      localSuccesses = 0;
    }
    local = { ...next };
  }

  /** @param {boolean} force */
  async function sync(force) {
    const time = now();
    if (!force && time - cachedAt < config.stateCacheMs) return local;
    try {
      adopt(await store.read());
      storeRecovered();
    } catch (error) {
      storeFailed(error);
    }
    cachedAt = time;
    return local;
  }

  /**
   * @param {BreakerRecord} from
   * @param {'closed'|'open'|'halfOpen'} to
   * @param {string} reason
   * @param {{ openUntil: number, openMs: number }} fields
   */
  async function transition(from, to, reason, fields) {
    /** @type {BreakerRecord} */
    const next = { state: to, generation: from.generation + 1, openUntil: fields.openUntil, openMs: fields.openMs };
    let result;
    try {
      result = await store.transition(from.generation, next);
      storeRecovered();
    } catch (error) {
      storeFailed(error);
      result = { won: true, record: next };
    }
    adopt(result.record);
    cachedAt = now();
    if (result.won && onStateChange) {
      try {
        onStateChange({ name, from: from.state, to, reason, openUntil: next.openUntil, generation: next.generation });
      } catch (error) {
        warn('onStateChange failed', { message: error instanceof Error ? error.message : String(error) });
      }
    }
    return result.won;
  }

  /** @param {BreakerRecord} from @param {'closed'|'open'|'halfOpen'} to @param {string} reason @param {{ openUntil: number, openMs: number }} fields */
  function transitionOnce(from, to, reason, fields) {
    if (!pending) {
      pending = transition(from, to, reason, fields).finally(() => {
        pending = undefined;
      });
    }
    return pending;
  }

  function windowTotals() {
    const oldest = Math.floor(now() / bucketMs) - BUCKETS;
    let requests = 0;
    let failures = 0;
    for (const [index, bucket] of buckets) {
      if (index <= oldest) {
        buckets.delete(index);
        continue;
      }
      requests += bucket.requests;
      failures += bucket.failures;
    }
    return { requests, failures };
  }

  /** @param {boolean} failed */
  function record(failed) {
    const index = Math.floor(now() / bucketMs);
    const bucket = buckets.get(index) || { requests: 0, failures: 0 };
    bucket.requests += 1;
    if (failed) bucket.failures += 1;
    buckets.set(index, bucket);
    consecutive = failed ? consecutive + 1 : 0;
  }

  /** @param {BreakerRecord} from @param {'probeFailed'|'failureRate'|'consecutive'} reason */
  function trip(from, reason) {
    const openMs = reason === 'probeFailed' ? Math.min(from.openMs * 2, config.maxOpenMs) : from.openMs;
    return transitionOnce(from, 'open', reason, { openUntil: now() + openMs, openMs });
  }

  /** @param {number} generation @param {'success'|'failure'|'ignore'} outcome */
  async function settleClosed(generation, outcome) {
    if (outcome === 'ignore' || generation !== local.generation || local.state !== 'closed') return;
    record(outcome === 'failure');
    if (outcome === 'success') return;
    if (config.consecutiveFailures > 0 && consecutive >= config.consecutiveFailures) {
      await trip(local, 'consecutive');
      return;
    }
    const totals = windowTotals();
    if (totals.requests >= config.minRequests && totals.failures * 100 >= config.failureRate * totals.requests) {
      await trip(local, 'failureRate');
    }
  }

  /** @param {number} generation @param {string} slot @param {'success'|'failure'|'ignore'} outcome */
  async function settleProbe(generation, slot, outcome) {
    let successes;
    if (slot.startsWith('local:')) {
      localProbes = Math.max(0, localProbes - 1);
      if (outcome === 'success') localSuccesses += 1;
      successes = localSuccesses;
    } else {
      try {
        successes = await store.settleProbe(generation, slot, outcome);
        storeRecovered();
      } catch (error) {
        storeFailed(error);
        successes = outcome === 'success' ? localSuccesses + 1 : localSuccesses;
        localSuccesses = successes;
      }
    }
    if (generation !== local.generation) return;
    if (outcome === 'failure') {
      await trip(local, 'probeFailed');
    } else if (outcome === 'success' && successes >= config.closeAfterSuccesses) {
      await transitionOnce(local, 'closed', 'probesSucceeded', { openUntil: 0, openMs: config.openMs });
    }
  }

  /** @param {BreakerRecord} current @param {string|undefined} slot @returns {BreakerPermit} */
  function permit(current, slot) {
    const generation = current.generation;
    let settled = false;
    /** @param {'success'|'failure'|'ignore'} outcome */
    const settle = async (outcome) => {
      if (settled) return;
      settled = true;
      if (slot === undefined) await settleClosed(generation, outcome);
      else await settleProbe(generation, slot, outcome);
    };
    return {
      allowed: true,
      state: /** @type {'closed'|'halfOpen'} */ (current.state),
      success: () => settle('success'),
      failure: (error) => {
        let failed;
        try {
          failed = Boolean(isFailure(error));
        } catch {
          failed = true;
        }
        return settle(failed ? 'failure' : 'success');
      },
      ignore: () => settle('ignore')
    };
  }

  /** @param {BreakerRecord} current @param {number} retryAfterMs @returns {BreakerDenied} */
  function denied(current, retryAfterMs) {
    return { allowed: false, state: /** @type {'open'|'halfOpen'} */ (current.state), retryAfterMs: Math.max(1, retryAfterMs), openUntil: current.openUntil };
  }

  /** @param {'open'|'closed'} to @param {number} openUntil @param {number} openMs */
  async function force(to, openUntil, openMs) {
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const current = await sync(true);
      if (await transition(current, to, 'manual', { openUntil, openMs })) return;
    }
    throw breakerError(`breaker ${name} could not apply a manual transition`, 'BREAKER_CONFLICT');
  }

  return Object.freeze({
    name,

    /** @returns {Promise<BreakerPermit|BreakerDenied>} */
    async acquire() {
      if (isClosed) throw breakerError(`breaker ${name} is closed`, 'BREAKER_CLOSED');
      let current = await sync(false);
      if (current.state === 'open' && now() >= current.openUntil) {
        await transitionOnce(current, 'halfOpen', 'timeElapsed', { openUntil: current.openUntil, openMs: current.openMs });
        current = local;
      }
      if (current.state === 'open') return denied(current, current.openUntil - now());
      if (current.state === 'closed') return permit(current, undefined);
      let slot;
      try {
        slot = await store.acquireProbe(current.generation, config.halfOpenProbes, config.probeTimeoutMs, now());
        storeRecovered();
      } catch (error) {
        storeFailed(error);
        slot = null;
        if (localProbes < config.halfOpenProbes) {
          localProbes += 1;
          localSlot += 1;
          slot = `local:${localSlot}`;
        }
      }
      if (slot === null) return denied(current, Math.max(config.stateCacheMs, 1));
      return permit(current, slot);
    },

    /** @param {{ retryAfterMs: number }} result */
    openError(result) {
      const retryAfterMs = Math.max(1, Number(result?.retryAfterMs) || 1);
      return Object.assign(new Error(`circuit ${name} is open`), { code: 'CIRCUIT_OPEN', retryable: true, retryAfterMs, breaker: name });
    },

    /** @param {{ ms?: number }} [forceOptions] */
    async forceOpen(forceOptions) {
      const ms = forceOptions?.ms === undefined ? config.openMs : forceOptions.ms;
      if (!Number.isSafeInteger(ms) || ms < 1) throw new TypeError('ms must be a positive integer');
      await force('open', now() + ms, Math.min(Math.max(local.openMs, config.openMs), config.maxOpenMs));
    },

    async reset() {
      await force('closed', 0, config.openMs);
    },

    snapshot() {
      const totals = windowTotals();
      return {
        name,
        state: local.state,
        openUntil: local.openUntil,
        generation: local.generation,
        window: { requests: totals.requests, failures: totals.failures },
        consecutive
      };
    },

    close() {
      isClosed = true;
    }
  });
}

/** @returns {BreakerStore} */
function createMemoryBreakerStore() {
  /** @type {BreakerRecord|null} */
  let current = null;
  /** @type {Map<string, number>} */
  let probes = new Map();
  let successes = 0;
  let seq = 0;
  return Object.freeze({
    async read() {
      return current && { ...current };
    },
    /** @param {number} expectGeneration @param {BreakerRecord} next */
    async transition(expectGeneration, next) {
      if (!STATES.includes(next.state)) throw new TypeError('invalid breaker state');
      const generation = current ? current.generation : 0;
      if (generation !== expectGeneration) return { won: false, record: current && { ...current } };
      current = { ...next };
      probes = new Map();
      successes = 0;
      return { won: true, record: { ...current } };
    },
    /** @param {number} generation @param {number} max @param {number} ttlMs @param {number} time */
    async acquireProbe(generation, max, ttlMs, time) {
      if (!current || current.state !== 'halfOpen' || current.generation !== generation) return null;
      for (const [slot, expiresAt] of probes) if (expiresAt <= time) probes.delete(slot);
      if (probes.size >= max) return null;
      seq += 1;
      probes.set(String(seq), time + ttlMs);
      return String(seq);
    },
    /** @param {number} generation @param {string} slot @param {'success'|'failure'|'ignore'} outcome */
    async settleProbe(generation, slot, outcome) {
      if (!current || current.generation !== generation) return -1;
      const held = probes.delete(slot);
      if (held && outcome === 'success') successes += 1;
      return successes;
    }
  });
}

module.exports = { createBreaker, createMemoryBreakerStore };
