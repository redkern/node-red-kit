# @redkern/node-red-kit Specification

Revision: 2026-11-27. Release 1.3.0 adds the `onInput` `onError` callback (KIT-ASYNC-7). Release 1.2.0 added the circuit breaker (section 7.1) and coordination primitives (section 8.1). Connection test, inspect, and the editor template are parked for 1.4.0 in [spec-1.4.0.md](spec-1.4.0.md). Normative Node-RED integration sources are listed in [standard.md](standard.md) and linked from [README.md](../README.md). This file is the requirement-ID source consumed by `check-req-ids`; implementation status is recorded separately in `verification.json`.

## 1. Purpose and boundaries

The kit is a CommonJS runtime library for independent redkern palettes. It has zero runtime, optional, and peer dependencies; no `node-red` package metadata/keyword; no registered node types, served editor resources, frontend bundle loaded by the runtime, global mutable state, process listeners, or private Node-RED/Express API use. Palettes pass their own `RED` object and required drivers such as ioredis.

Runtime constructors call `RED.nodes.createNode(this, config)` before `rk.bind(this)`. Input handlers use the supplied `send`, preserve unrelated message fields, and delegate exactly-once native `done` to kit. The editor remains palette-owned. Test fixtures use the real Node-RED runtime and `node-red-node-test-helper`; mocks alone do not establish runtime compatibility.

## 2. Public API and architecture

`init(RED, options)` creates palette state without I/O. `rk.bind(node)` creates one node context per initialized runtime node; duplicate bind is rejected. `rk.plugin({ id })` returns a long-lived plugin context without node status, input, startup, close, or node-owned resource APIs. A configured metrics source can be leased by a plugin, which must release its lease explicitly. Module state is limited to pure functions/classes/immutable constants. Independently loaded package copies do not share closures.

The root export contains `init`, `names`, `instanceId`, `parseConfig`, `readEnv`, `readSettings`, `secureCompare`, `extractToken`, `requireSecret`, `backoff`, `sleep`, `retry`, `withTimeout`, `createLimiter`, `classifyError`, `createBreaker`, `createMemoryBreakerStore`, `ConfigError`, and `PublicError`. The `./redis` subpath contains `createRedisClient`, `classifyRedisError`, `defineScripts`, `hashTag`, `createRedisBreakerStore`, and `createCoord`. The test-only `./testing` subpath contains `createVirtualClock` and `createFakeCoord` (section 8.1). `exports` also exposes `./package.json`; deep imports are unsupported. Types are generated from JSDoc and committed; consumer fixtures cover `node10`, `node16`, and `nodenext` resolution.

The normative contexts are:

```js
const rk = kit.init(RED, {
	domain: 'redis', settingsType: 'redkern-redis-config', params: {},
	enabledByDefault: true, redact: [], secrets: {}, metrics: undefined,
	internalServer: undefined
});

const k = rk.bind(node);
```

`rk` provides `names`, `config`, `enabled`, `disabledReason`, `bind(node)`, `plugin({ id })`, and `createRouteRegistry(route)`. `k` provides `configure`, `readSecret`, `requireSecret`, `secret`, `log`, `status`, `track`, `signal`, `onStart`, `onInput`, `onClose`, `metrics`, and `internalServer`. Optional services are `undefined` when not configured. Unsupported future-stage services/options fail explicitly; no silent no-op APIs.

## 3. Naming

- KIT-NAME-1. `names(domain)` is pure and returns a frozen object with `typePrefix`, `category`, `routeBase`, `permRead`, `permWrite`, `permData`, `envPrefix`, `logPrefix`, and `cssPrefix`. It does not return `settingsKey`.
- KIT-NAME-2. Domain matches `^[a-z]{2,16}$`; runtime has no domain/port registry. Defaults are palette-owned and the registry table lives in `standard.md`. [review]
- KIT-NAME-3. Kit does not rename data identifiers or migrate existing Redis/Kafka/message schemas. [review]
- KIT-NAME-4. `instanceId()` returns `os.hostname()` and never reads `HOSTNAME`. Any palette migration that changes stored IDs explicitly compares old and new IDs; see the palette checklist.

## 4.1. Architecture

- KIT-ARCH-1. No module-level mutable runtime state, caches, registries, or shared keys.
- KIT-ARCH-2. State is owned by init/factories and explicitly passed through closures.
- KIT-ARCH-3. No global/process listeners or writes; `process.env` is read only by `readEnv`. [lint]
- KIT-ARCH-4. Integrations use documented public Node-RED/Node.js/Express APIs; no private runtime fields or direct `@node-red/*` imports. [lint]
- KIT-ARCH-5. Exact TypeScript version; declarations are generated from JSDoc and checked with `checkJs`. [CI]
- KIT-ARCH-6. `exports` exposes only `.`, `./redis`, `./testing`, and `./package.json`; internal deep imports fail. Runtime modules never require `./testing`. [lint]
- KIT-ARCH-7. No kit runtime/optional/peer dependencies; Node-RED is dev-only. [CI]
- KIT-ARCH-8. Init configures palette state; bind configures one node and rejects duplicate binding.
- KIT-ARCH-9. Plugin context has no node-owned lifecycle/resources and no automatic shutdown event. [review]
- KIT-ARCH-10. Independently loaded kit copies share no closures or secret owners; versioned metrics events are explicit interop.

## 4. Config and environment

- KIT-CFG-1. `parseConfig(config, schema)` is pure and returns `{ ok: true, value }` or `{ ok: false, errors }`; invalid results contain no partial value. Issues are `{ field, code, message }` and never echo actual values. `k.configure` is one-shot and runs before startup/input.
- KIT-CFG-2. Types are `int`, `float`, `bool`, `str`, `list`, `enum`; schema options are `default`, `min`, `max`, `required`, `values`. Invalid schemas/defaults throw synchronously. Integers are safe integers; numeric strings must be complete decimal values; booleans accept true/false/0/1; strings do not coerce; lists preserve order/duplicates and reject empty elements; enum matching is exact. Bounds are inclusive and apply to numeric values, Unicode code points, or list length.
- KIT-CFG-3. Absent/null/empty fields use defaults. Explicit `0`, `false`, and `[]` remain values. Required empty values/defaults are rejected; inputs are not mutated.
- KIT-CFG-4. Any invalid configured field blocks I/O. Invalid node config blocks input even without `onStart`; config/start failures complete inputs with `NODE_START_FAILED`.
- KIT-CFG-5. Flow config is never overwritten by kit env/settings lookup or re-expanded by `process.env`. A remaining whole-property Node-RED `${NAME}` or `${$parent.NAME}` placeholder is an error; partial literal strings remain literal. TypedInput env evaluation belongs to the palette and uses public `RED.util.evaluateNodeProperty`.
- KIT-CFG-6. `readEnv(name)` accepts a complete `REDKERN_*` name. `readSettings(RED, settingsType, schema)` reads only allowlisted properties named with the Node-RED type-prefixed camelCase convention. Plugin-only contexts have no settings fallback; secrets are never exportable to editor settings.
- KIT-CFG-7. `enabled` priority is non-empty domain env, non-empty custom setting, then `enabledByDefault`. Accepted values are true/false/1/0, case-insensitive. False disables I/O and completes inputs quietly; malformed input disables I/O and reports `PALETTE_DISABLED_INVALID` through native Catch semantics.
- KIT-CFG-8. Palette parameter names are lowerCamelCase, map unambiguously to `REDKERN_<DOMAIN>_<UPPER_SNAKE_CASE>`, and cannot redeclare reserved fields. [lint]
- KIT-CFG-9. Disabled palettes need not validate runtime values, but schema structure is always checked. Enabled palettes with invalid params/secrets fail closed before I/O; settings/env changes require runtime restart.

## 5. Secrets and auth

- KIT-SEC-1. `k.readSecret(field, { legacyConfig } = {})` reads runtime credentials after `createNode`, registers values before logging, and returns string/undefined. Palette editor and runtime credential definitions must match; see the palette checklist.
- KIT-SEC-2. Legacy fallback is opt-in and applies only when the credential property is absent, never when explicitly cleared. Warn once per node; a palette may use an explicit marker where the runtime normalizes absence/empty.
- KIT-SEC-3. `k.secret(value)` returns idempotent release; close releases automatically. Palette-level value leases are refcounted. Redaction covers all secret lengths, encoded URL representations, configured field names, nested arrays/objects, Error message/stack/cause and cycles without mutating input.
- KIT-SEC-4. Kit does not migrate historical secrets. If a palette migration moves secrets out of flows or Git history, the palette must rotate them and handle repository/backup history. [palette migration]
- KIT-SEC-5. Diagnostics pass through kit sanitization. Direct console/raw-response logging and arbitrary payload contents are outside the guarantee and prohibited for secret-bearing values. [review]
- KIT-SEC-6. Managed operations use a redaction snapshot; late operations log only fixed codes/operation IDs and do not retain secret snapshots indefinitely.
- KIT-SEC-7. `init({ secrets })` reads only domain env tokens or private custom settings; required internal tokens are 32-4096 printable ASCII characters without whitespace, have no default, are not exported to editor, and are unique across route classes.
- KIT-AUTH-1. `secureCompare` accepts non-empty strings only and HMACs both with fresh random key per call before `timingSafeEqual`.
- KIT-AUTH-2. `extractToken` accepts an unambiguous Bearer header or `x-api-key`, never query parameters; repeated/combined headers and tokens over 4096 bytes fail closed.
- KIT-AUTH-3. `requireSecret(k, value, label)` returns boolean and adds permanent `SECRET_REQUIRED` config issue before I/O.
- KIT-AUTH-4. Admin write methods require JSON with UTF-8; without `adminAuth`, kit admin routes fail closed. [CI]
- KIT-AUTH-5. Read/write/data permissions are distinct; data access never follows implicitly from read/write. [CI]

## 6. HTTP and service leases

- KIT-HTTP-1. Admin route registry uses `RED.httpAdmin`, `RED.auth.needsPermission`, domain `routeBase`, static suffix paths, and one registration per runtime closure. Disabled admin API does not create another listener.
- KIT-HTTP-2. Registry exposes `add/remove/size/available`; duplicate IDs fail, removal is idempotent, handlers receive immutable active-entry snapshots.
- KIT-HTTP-3. No global route registry or private middleware removal. No active entries means 503; redeploy does not construct a new `rk`.
- KIT-HTTP-4. `PublicError` is 400-499 and returns sanitized public fields; unknown errors become 500 with a request ID and sanitized logs.
- KIT-HTTP-5. Admin limits are configured through Node-RED `apiMaxLength`; internal body and header/request/concurrency limits are explicit.
- KIT-HTTP-6. Internal routes require explicit local or named-token auth. Local checks exact loopback addresses only. Mixed local/token listeners are forbidden.
- KIT-HTTP-7. `acquire` returns `{ ready, release }`; ownership is per-rk, leases release on close, listen/close races are serialized, and last release drains then closes connections.
- KIT-HTTP-8. Listen failures surface status/log and retry while owners exist; successful retry removes only the service error overlay.
- KIT-HTTP-9. Palette deployment preStop must await drain and fail on unexpected refusal/timeout; it cannot treat every ECONNREFUSED as success. [palette deployment]
- KIT-HTTP-10. Kit never registers on `RED.httpNode`.
- KIT-HTTP-11. Admin/internal handlers share a sanitized response facade, exact routing and normalized request contract.
- KIT-HTTP-12. Handler timeout/disconnect abort request signal; late results cannot write another response.

## 7. Resilience, async, logging, lifecycle

- KIT-RES-1. `backoff` supports full/equal/fractional jitter with finite validation and hard max.
- KIT-RES-2. `sleep` removes timer/listener and rejects with `AbortError` on signal abort.
- KIT-RES-3. `retry(fn, options)` calls `fn({ attempt, signal })`; retry requires explicit `retryOn`, abort is never retried.
- KIT-RES-4. `withTimeout` clears timers/listeners and consumes late rejection; timeout does not claim to cancel I/O.
- KIT-RES-5. Limiter requires concurrency/maxQueue and provides FIFO `run`, `close`, `stats`; overflow is `LIMITER_QUEUE_FULL`, queued aborts reject, active tasks retain slots until settle.

## 7.1. Circuit breaker

Stops calls to a failing dependency, lets a bounded number of probes through after a cool-down, and closes again after successful probes. Outcomes are counted in the calling process; only the breaker state is shared through the store, so the hot path does not add a Redis round trip per call.

```js
const breaker = kit.createBreaker({
	name: 'payments-api',
	store: createRedisBreakerStore(handle, { key: hashTag('pod-gateway', 'cb:api-1') }),
	isFailure: (error) => error.code === 'UPSTREAM_TIMEOUT' || error.statusCode >= 500,
	failureRate: 50, minRequests: 20, windowMs: 30000, consecutiveFailures: 10,
	openMs: 30000, maxOpenMs: 300000, halfOpenProbes: 1, closeAfterSuccesses: 2,
	onStateChange: (change) => log.warn(change)
});

const permit = await breaker.acquire();
if (!permit.allowed) throw breaker.openError(permit); // CIRCUIT_OPEN, retryable, retryAfterMs
try { const result = await call(); permit.success(); return result; }
catch (error) { permit.failure(error); throw error; }
```

- KIT-BRK-1. `createBreaker(options)` validates options synchronously and rejects unknown keys. `name` matches `^[A-Za-z0-9._:-]{1,64}$`; `store` and `isFailure` are required; there is no implicit failure classification. Optional `onStateChange`, `logger` (an object with `warn`, used for store errors and callback failures), and `now` (a millisecond clock, for tests) complete the option set.
- KIT-BRK-2. Defaults: `failureRate` 50 (1-100 percent), `minRequests` 20, `windowMs` 30000 split into 10 buckets, `consecutiveFailures` 10 (0 disables), `openMs` 30000, `maxOpenMs` 300000, `halfOpenProbes` 1, `closeAfterSuccesses` 2, `probeTimeoutMs` 60000, `stateCacheMs` 1000. All are safe integers; `openMs <= maxOpenMs`.
- KIT-BRK-3. States are `closed`, `open`, and `halfOpen`. Closed trips to open when the window holds at least `minRequests` outcomes and the failure percentage reaches `failureRate`, or when `consecutiveFailures` failures arrive in a row. Open becomes halfOpen once `openUntil` has passed. HalfOpen closes after `closeAfterSuccesses` successful probes and reopens on any probe failure, doubling the open period up to `maxOpenMs`; a close resets the open period to `openMs`.
- KIT-BRK-4. `acquire()` resolves `{ allowed: true, state, success(), failure(error), ignore() }` or `{ allowed: false, state, retryAfterMs, openUntil }`. It never throws for an open circuit. Settling a permit twice is a no-op; `failure(error)` calls `isFailure` and counts a non-failure as success.
- KIT-BRK-5. In halfOpen at most `halfOpenProbes` permits are outstanding across all processes sharing the store. A probe permit not settled within `probeTimeoutMs` is released by the store, so a lost caller cannot wedge the breaker.
- KIT-BRK-6. Permits acquired before a transition settle normally; their outcomes count only toward the state in which they were acquired (generation check), so late results from an earlier period never trip or close the current one.
- KIT-BRK-7. `breaker.openError(denied)` returns an Error with code `CIRCUIT_OPEN`, `retryable: true`, `retryAfterMs`, and the breaker name; no other fields.
- KIT-BRK-8. State changes go through the store with compare-and-set on a generation number; when two processes race, exactly one transition wins and the loser adopts the stored state. Each process reads shared state at most once per `stateCacheMs` and immediately after its own transition.
- KIT-BRK-9. `onStateChange({ name, from, to, reason, openUntil, generation })` is called once per transition won by this process, with reasons `failureRate`, `consecutive`, `probeFailed`, `probesSucceeded`, `manual`, or `timeElapsed`. Callback errors are caught and logged, never thrown into callers.
- KIT-BRK-10. `forceOpen({ ms })`, `reset()`, and `snapshot()` support operator control and inspection; `snapshot()` returns `{ name, state, openUntil, generation, window: { requests, failures }, consecutive }` without errors or payloads. `close()` stops timers; later `acquire` calls reject with `BREAKER_CLOSED`.
- KIT-BRK-11. `createMemoryBreakerStore()` keeps state in the breaker's own closure. `createRedisBreakerStore(handle, { key, ttlMs })` keeps state in one hash under a hash-tagged key with Lua CAS and probe slots with expiry, refreshes TTL on writes (default 24 h). When the store is unavailable the breaker keeps working on process-local state, logs once per error code, and resynchronizes on recovery; a Redis outage neither blocks traffic nor disables protection.
- KIT-BRK-12. Clocks: `openUntil` is an absolute millisecond timestamp written by the transitioning process; documentation states that cross-process clock skew shifts reopen time by the skew. Timers are unref'd.
- KIT-BRK-13. Unit tests drive every transition with an injected clock; integration tests cover CAS races between two processes, probe-slot expiry, Redis outage fail-open, and Redis Cluster key slots. [CI]

## 7.2. Async, logging, lifecycle

- KIT-ASYNC-1. `track` returns boolean, catches rejection, respects close, ignores expected AbortError status changes.
- KIT-ASYNC-2. `onInput(handler, options)` requires concurrency; handler receives `(msg, send)`, kit owns exactly-once native done. Startup queue has bounded capacity and message-arrival deadlines.
- KIT-ASYNC-3. Unit/integration run with strict unhandled rejection; late rejection tests use child processes. [CI]
- KIT-ASYNC-4. Native input send/done and message identity/properties follow Node-RED semantics; no Node-RED 0.x support.
- KIT-ASYNC-5. Guarded send after completion/timeout/close is ignored and diagnosed; close drains queued/active work against one deadline.
- KIT-ASYNC-6. Palette source nodes use `node.send`; EventEmitter errors are handled; payload type behavior is palette-documented. [palette]
- KIT-ASYNC-7. `onInput` accepts an optional `onError(error, { stage, code })` callback, called exactly once for every message that is rejected or fails, independent of `errorOutput`. `stage` is `config`, `startup`, `startup_queue`, `queue`, `handler`, or `close`; `code` is the error code or `INPUT_ERROR`; `error` is the sanitized error. The callback runs after errorOutput routing or native `done`, which it does not change. Successful input, a disabled palette, and late settlements do not call it. Sync throws and async rejections from the callback are caught and logged as `INPUT_ON_ERROR_FAILED` without their content.
- KIT-LOG-1. Logger redacts before Node-RED logging, deduplicates only explicit keys/codes, emits trailing suppression summaries, and bounds its LRU at 256.
- KIT-LOG-2. Logs carry domain/node or explicit plugin identity and safe correlation ID.
- KIT-LOG-3. Status color/shape map is shared; text is at most 19 code points; system overlays preserve lower-priority state.
- KIT-LOG-4. Native done errors preserve Catch behavior. `errorOutput` is last output, requires output count, sanitizes error fields, preserves previous error, and does not also trigger Catch.
- KIT-LOG-5. Status updates coalesce with trailing update at 250 ms default; timers unref and clear on close.
- KIT-LIFE-1. One LIFO close stack shares 10-second node deadline across cleanup; failed/skipped steps call force once and do not block older cleanup.
- KIT-LIFE-2. Close sets closing, aborts node signal, stops dispatch, and drains/cancels queued work.
- KIT-LIFE-3. `onStart` is registered once before input and runs after synchronous registration; attempt carries number/signal/close stack. Failed cleanup has a 5-second budget before retry; unsafe cleanup stops retry.
- KIT-LIFE-4. Redeploy during startup prevents readiness/stack transfer and cleans current attempt; late resource registration has explicit force/cleanup handling.
- KIT-LIFE-5. Plugin context has no shutdown stack or `flows:stopped` stop semantics. [review]
- KIT-LIFE-6. Failed attempt resources must be closed or forced before retry; unknown cleanup stops startup.
- KIT-LIFE-7. Successful startup does not restart automatically on driver outage; palettes handle reconnect and operations.

## 8. Redis and metrics

- KIT-RDS-1. Redis subpath receives the ioredis constructor from the palette and returns lazy `{ client, connect, close, force }` handles.
- KIT-RDS-2. Redis mode, topology, credentials, TLS, and timeout inputs are explicitly validated.
- KIT-RDS-3. Shared/blocking/subscriber roles have explicit safe queue, replay, timeout, and autopipeline settings.
- KIT-RDS-4. Cluster rejects nonzero DB and validates TLS against advertised hostnames.
- KIT-RDS-5. Connection name is diagnostic only and is restored on reconnect.
- KIT-RDS-6. Connection errors use deduplicated safe logging and explicit error classification.
- KIT-RDS-7. Scripts use defineCommand and never overwrite client methods.
- KIT-RDS-8. Hash tags reject ambiguous brace input; key schema remains palette-owned.
- KIT-RDS-9. Kit does not claim exactly-once or replay unknown destructive commands. Integration requires standalone, 3+ master cluster, replicas for failover, TLS hostname fixtures and fault-injection proxy.
- KIT-MET-1. Metrics source is rk-owned and refcounted with node-owned or explicitly released plugin-owned leases.
- KIT-MET-2. Version 1 accepts Prometheus text 0.0.4 and rejects OpenMetrics.
- KIT-MET-3. Sources use sourceId and versioned `redkern:metrics:*` events with safe rediscovery.
- KIT-MET-4. Kit does not depend on prom-client or aggregate scrapes; receiver owns duplicate metric checks. [review]

## 8.1. Coordination primitives

Redis-backed building blocks for coordinating pods without a leader: rate limits, idempotency claims, distributed semaphores, a delayed queue with visibility timeouts, per-tick locks, and revisioned hashes. flow-control, jobs, journey, scheduler, and gateway build on them, so each primitive's key format and semantics are a stored-data contract.

```js
const { createRedisClient, createCoord, hashTag } = require('@redkern/node-red-kit/redis');
const coord = createCoord(handle.client);

const limit = await coord.gcra(hashTag('redkern:flowctl', 'push'), { rate: 100, periodMs: 1000, burst: 20 });
if (!limit.allowed) await sleep(limit.retryAfterMs);

const claim = await coord.claim(hashTag('redkern:flowctl', 'dedupe:trip-42'), { token, pendingTtlMs: 60000 });
if (claim.state === 'new') { /* work */ await coord.commit(key, { token, doneTtlMs: 86400000 }); }

const queue = coord.delayedQueue(hashTag('redkern:jobs', 'default'), { visibilityMs: 30000 });
await queue.add('job-1', Date.now() + 5000, JSON.stringify(data), { tags: ['user:7'] });
for (const job of await queue.claim(10)) { /* work */ await queue.ack(job.id, job.token); }
```

- KIT-CRD-1. `createCoord(client)` from `./redis` takes an ioredis client or cluster (role `shared`), defines its Lua scripts with `defineScripts` (KIT-RDS-7) on first use per client, and returns a frozen object. Every key passed to a primitive contains exactly one non-empty hash tag (`hashTag`, KIT-RDS-8); derived keys append suffixes after it, so every script touches one slot and works in Redis Cluster. Time-dependent decisions use `redis.call('TIME')` inside the script, so pod clock skew does not affect them. Redis 6.2 is the minimum (script effects replication). Invalid options throw `TypeError` synchronously; Redis errors reject unchanged.
- KIT-CRD-2. `gcra(key, { rate, periodMs, burst = rate, cost = 1 })` resolves `{ allowed, remaining, retryAfterMs, resetAfterMs }`. It implements the generic cell rate algorithm with one string key holding the theoretical arrival time and a TTL of the time to full recovery. `rate`, `periodMs`, `burst`, and `cost` are positive safe integers with `cost <= burst`; a denied call consumes nothing and `retryAfterMs` is the wait until `cost` would be allowed.
- KIT-CRD-3. `windowLimit(key, { windows: [{ limit, periodMs }], cost = 1, consume = true })` resolves `{ allowed, retryAfterMs, windows: [{ limit, periodMs, used }] }`. Up to 4 windows with distinct periods share one sorted set and are checked and consumed atomically: either all windows accept `cost` and it is recorded, or none changes. `limit` is 1-1000, `cost <= ` the smallest limit, `consume: false` only checks. Entries older than the longest window are trimmed and the keys expire after it.
- KIT-CRD-4. `claim(key, { token, pendingTtlMs })` resolves `{ state }` of `new`, `inFlight`, or `done`. A new claim stores the token as pending with `pendingTtlMs`; claiming again with the same pending token returns `new` and refreshes the TTL. `commit(key, { token, doneTtlMs })` turns the caller's pending claim into done and resolves `true`, also when it is already done with that token; `release(key, { token })` deletes only the caller's pending claim. Both resolve `false` for another token or a missing key, so a caller whose claim expired cannot overwrite a newer owner. Tokens match `^[A-Za-z0-9._:-]{1,128}$`.
- KIT-CRD-5. `semaphore(key, { max, leaseMs })` returns `{ acquire(token), renew(token), release(token), count() }`. Holders live in a sorted set scored by lease expiry; expired holders are removed in the same script before every decision. `acquire` resolves `{ acquired, fence, holders }`, where `fence` is a strictly increasing integer from a counter key without TTL, kept for the token while it holds the lease; acquiring again with a held token renews it and returns the same fence. `renew` resolves `false` for an expired or unknown token. `max` is 1-10000.
- KIT-CRD-6. `delayedQueue(key, { visibilityMs })` returns `add(id, dueAt, data, { onExists = 'keep', tags = [], expiresAt })` resolving `added`, `replaced`, or `exists`; `cancel(id)` resolving a boolean; `cancelByTag(tag, { batch = 100 })` resolving `{ removed, more }`; `claim(n)` resolving up to `n` (1-1000) due items `{ id, data, token, attempts, dueAt }`; `ack(id, token)`; `nack(id, token, retryAt)`; `extend(id, token, ms)`; and `stats()` resolving `{ scheduled, ready, processing }`. `claim` first returns items whose visibility expired to the due set, drops items past `expiresAt`, then moves due items to processing with a fresh token and `attempts + 1`. `ack`, `nack`, and `extend` resolve `false` when the token is stale. Item keys have no TTL so `volatile-lru` eviction never drops scheduled work. `data` is a string of at most 512 KiB; ids and tags match the token pattern.
- KIT-CRD-7. `tickLock(key, { scheduledAt, ttlMs, token })` resolves `true` for exactly one caller per `scheduledAt` using `SET NX PX` on a key derived from the scheduled tick, not the current time, so one pod runs each tick without leader election.
- KIT-CRD-8. `casHash(key, { expectRev, set = {}, unset = [], queue })` resolves `{ ok, rev }`. The hash field `rev` is the revision (0 when the hash is absent); on a match the script applies `set`/`unset`, increments `rev`, and applies the optional `queue: { key, add: [...], cancel: [...], cancelTags: [...] }` operations atomically. The queue key must use the same hash tag. On a mismatch nothing changes and `rev` is the current revision. `readHash(key)` resolves `{ rev, fields }` with `rev` removed from `fields`. Field names other than `rev` match `^[A-Za-z0-9._:-]{1,128}$`; values are strings.
- KIT-CRD-9. The `./testing` subpath exports `createVirtualClock(start)` and `createFakeCoord({ clock })`, an in-memory coord with the same API and results driven by the virtual clock. One contract suite runs against the fake and against real Redis; integration tests run it on standalone Redis and on Redis Cluster. [CI]
- KIT-CRD-10. Declarations are generated for every primitive. Key formats are public: `gcra` uses `key`; `windowLimit` uses `key` and `key:seq`; `claim` uses `key` with values `p:<token>` and `d:<token>`; `semaphore` uses `key`, `key:fence`, and `key:tokens`; `delayedQueue` uses `key:due`, `key:proc`, `key:data`, `key:meta`, `key:seq`, and `key:tag:<tag>`; `tickLock` uses `key:<scheduledAt>`. Changing a format or its meaning is a major kit release because state outlives palette versions. [review]

## 9. Node-RED creation rules

- KIT-NR-2 through KIT-NR-5 apply to palette repositories. The kit ships no node types or editor resources; kit releases record these requirements as not applicable only when `check:pack` confirms that boundary and the palette checklist remains required for each consuming palette.

- KIT-NR-1. The real-runtime fixture calls `RED.nodes.createNode` before bind and verifies input/send/done behavior. Palette node names match across runtime/editor/help/template as checked by the palette checklist. [CI]
- KIT-NR-2. Palette node input/output counts, editor outputs, wires and error-output placement remain consistent. [palette]
- KIT-NR-3. Palette config nodes use `category: 'config'`, no flow ports, documented config references, missing-reference handling, and shared resource ownership. [palette]
- KIT-NR-4. Palette editor JS is strict-mode IIFE; credentials are not copied into flow properties; runtime validation remains authoritative. [palette]
- KIT-NR-5. Palette help describes inputs, each output, payload types, message changes, queue/order/error semantics, and credential prerequisites. [palette]
- KIT-NR-6. The kit package rejects Node-RED palette metadata/keyword, registers and serves no editor resources; palette package metadata is checked by the palette checklist. [CI]
- KIT-NR-7. Integration uses the real Node-RED runtime/test-helper for node construction, input/send/message semantics, and runtime credentials; kit unit tests exercise public settings/admin APIs. Palette repositories test editor, deploy, and config-node workflows through the palette checklist. [CI]

## 10. Release, evidence and stages

Node.js minimum is 22. Node-RED support target is `>=4.1.0 <6.0.0`, published only for combinations actually tested and consistent with engine requirements. Kit has zero runtime dependencies and 100% executable line/branch coverage. TypeScript is pinned exactly; declarations are generated and committed from JS/JSDoc. Package files use strict whitelist/exports, changelog, public scoped access, exact repository metadata and provenance policy.

`docs/verification.json` maps each requirement to a stage and actual test/CI/lint/review evidence. Test evidence must correspond to assertions; skipped/todo/failing tests do not pass. Future-stage items remain explicitly deferred until RC; stable has no deferred requirements.

Stages: `alpha.1` init/bind/plugin, naming, config, secrets, resilience, async, logging, lifecycle, Node-RED conventions and standard; `alpha.2` auth/HTTP/metrics; `beta.1` Redis; `rc.1` API freeze and full matrix; `1.0.0` kit publishes before first stable palette. A release gate blocks on unavailable runtime/tooling evidence rather than claiming it passed.

## 11. Current stage evidence

The complete target remains larger than this implementation. See [verification.json](verification.json) for implemented, deferred, and failing evidence; this document is not a claim that alpha.1 acceptance is already complete.