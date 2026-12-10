# @redkern/node-red-kit

Shared runtime library for redkern Node-RED palettes. It registers no node types, editor resources, or runtime plugins by itself and has no runtime dependencies.

> **Status:** Stable release, version `1.7.0`. Implemented: init/bind/plugin, naming, config, secrets, auth, admin/internal HTTP, metrics source lifecycle, Redis client factory, resilience, async, logging, and lifecycle.

## Requirements

- Node.js 22 or newer
- Node-RED runtime APIs are used through the `RED` object supplied to the palette

## Initialize a palette

Call `init` once in the palette module closure. Every node constructor must call `RED.nodes.createNode` before `bind`:

```js
const kit = require('@redkern/node-red-kit');

module.exports = function (RED) {
  const rk = kit.init(RED, {
    domain: 'gateway',
    settingsType: 'redkern-gateway-config'
  });

  function PrefixNode(config) {
    RED.nodes.createNode(this, config);
    const k = rk.bind(this);
    const parsed = k.configure(config, {
      prefix: { type: 'str', default: '' }
    });

    k.onInput(async (msg, send) => {
      if (!parsed.ok) throw new kit.ConfigError(parsed.errors);
      if (typeof msg.payload !== 'string') {
        throw new kit.ConfigError([
          { field: 'payload', code: 'INVALID_TYPE', message: 'Expected string' }
        ]);
      }
      msg.payload = parsed.value.prefix + msg.payload;
      send(msg);
    }, { concurrency: 8, maxQueue: 800 });
  }

  RED.nodes.registerType('redkern-gateway-prefix', PrefixNode);
};
```

The input handler receives `(msg, send)` only. Kit owns Node-RED's native `done` callback, calls it once after success, and calls `done(error)` after a rejected handler. It forwards the provided `send` callback and does not JSON-clone messages. Async startup must be registered before `onInput`; when `onStart` exists, `startQueueTimeoutMs` is required.

## Configuration

`init(RED, options)` returns `{ names, config, enabled, disabledReason, bind(node), plugin({ id }), createRouteRegistry(route) }`. Palette parameters resolve from non-empty `REDKERN_<DOMAIN>_<NAME>`, then the Node-RED custom setting derived from `settingsType`, then the schema default. Empty environment/settings values fall through. Invalid selected values do not fall through and disable the palette before I/O.

`parseConfig(config, schema)` returns `{ ok: true, value }` or `{ ok: false, errors }`; there is no partial value on failure. Supported schema types are `int`, `float`, `bool`, `str`, `list`, and `enum`. `readEnv(name)` accepts only a complete `REDKERN_*` variable name. `readSettings(RED, settingsType, schema)` reads only schema-allowlisted fields using Node-RED's type-prefixed camelCase setting names.

Node fields are read only from the flow config. Kit does not re-expand values from `process.env`. Node-RED whole-property `${NAME}` placeholders that remain unresolved become safe config errors.

## Secrets

Declare credentials in the palette's editor definition, then read them with `k.readSecret(field, { legacyConfig })`. An explicitly present empty credential means cleared and does not revive a legacy value. Legacy fallback is opt-in and emits a one-time warning. Use `k.requireSecret(value, label)` before `onStart` when a value is mandatory. `k.secret(value)` returns an idempotent release function and also releases automatically when the node closes.

Secrets declared in `init({ secrets })` are read from `REDKERN_<DOMAIN>_<NAME>_TOKEN` or the corresponding private `settingsType` setting. Required values must be 32-4096 printable ASCII characters without whitespace. Values are never included in `rk.config`; active values and sensitive fields are redacted from kit logs and error-output messages.

## Async and lifecycle

`k.onStart(async (attempt) => {}, { classify, startAlertMs })` retries transient failures with capped full-jitter backoff. `attempt` provides its number, signal, and `onClose(fn, { force })`. Each failed attempt is cleaned before retry.

`k.onInput(handler, { concurrency, maxQueue, startQueueTimeoutMs, errorOutput, outputCount, onError })` uses a bounded FIFO limiter. Startup deadlines begin when a message arrives. `errorOutput` requires an `outputCount`; failures go to the last output and native `done()` is called without an error. `onError(error, { stage, code })` (since 1.3.0) is called exactly once for every rejected or failed message, with or without `errorOutput`, after the usual routing. `stage` is `config`, `startup`, `startup_queue`, `queue`, `handler`, or `close`; `INPUT_QUEUE_FULL` arrives with stage `queue` (limiter full) or `startup_queue` (startup queue full). A throw or rejection inside `onError` is logged as `INPUT_ON_ERROR_FAILED` and never changes `send`/`done`. `k.onClose(fn, { force })` adds a LIFO cleanup step under the shared close budget. Active input work drains before resource cleanup under that same deadline.

Since 1.7.0, `queueFullCode` optionally replaces `INPUT_QUEUE_FULL` for both queue-full stages in native completion, error output and `onError`. It must be an uppercase ASCII code of at most 64 characters. Other errors are unchanged.

`k.track(promise, { label, key })` consumes rejection and resolves to a boolean. Managed input, startup, track, close, and HTTP operations take a redaction snapshot when they start, so a secret stays masked even if its owner (for example a config node) closes first. Work that settles after its timeout or after close is reported only as `LATE_OPERATION_COMPLETED` or `LATE_OPERATION_FAILED` with an operation ID; the original error or result is never serialized. `classifyError(error)` returns `config`, `auth`, `transient`, or `stop` (AbortError). `backoff(options)` returns `next()`/`reset()`. `sleep(ms, signal)` is abortable. `retry(fn, options)` invokes `fn({ attempt, signal })` and retries only when its explicit `retryOn(error)` predicate allows it. `withTimeout(promise, ms, options)` stops waiting but does not cancel the underlying operation. `createLimiter({ concurrency, maxQueue })` returns `run`, `close`, and `stats`.

## Trace propagation

`k.trace.extract(msg, headers)` validates a W3C version 00 `traceparent` string or Buffer and
stores it in `msg.redkern.trace.traceparent`. `k.trace.inject(msg, headers)` writes the same value
as a lowercase `traceparent` header without overwriting an existing header (case-insensitive).
Each returns a boolean. Invalid context is ignored and logged without its value; extraction clears
stale message trace context when no valid header exists. This propagates existing context only:
it does not create IDs or spans and does not handle `tracestate` or baggage.

## Authentication and admin routes

`secureCompare(expected, supplied)` uses fresh-key HMAC digests and `timingSafeEqual`. `extractToken(req)` accepts an unambiguous Bearer or `x-api-key` header; query tokens are rejected. `requireSecret(k, value, label)` validates a required node secret. `PublicError(status, message, { code })` represents a public 4xx response.

`rk.createRouteRegistry({ method, path, permission, handler })` registers on `RED.httpAdmin` through `RED.auth.needsPermission`. Without `adminAuth` the route answers 503 `ADMIN_AUTH_REQUIRED` and the context logs one warning; with `httpAdminRoot: false` nothing is registered, no alternative listener is created, and the reason is logged once. A route may set its own `handlerTimeoutMs`. Paths are static suffixes under `rk.names.routeBase`; write methods require `application/json` with optional UTF-8 charset. The handler receives a normalized request, response facade, and active-entry snapshot. `init({ internalServer })` creates a lazy listener with exact local/token auth and per-node acquire/release leases. One listener is either loopback-only (all routes `auth: 'local'`, bound to 127.0.0.1) or token-only (bound to 0.0.0.0); mixing is rejected at init, so a drain route on an exposed metrics listener needs its own token. An acquire that arrives while the last lease is closing the listener waits for that close and then opens a new listener. Cluster retry, mesh/preStop evidence, and fault-injection acceptance remain release work.

Since 1.7.0, a local-only internal route can set `rootAlias: true` to serve its static path both at the root and under the existing domain prefix. The same listener, peer check and lifecycle apply to both paths; token routes cannot use this option.

```js
module.exports = function (RED) {
  const rk = kit.init(RED, {
    domain: 'gateway',
    internalServer: {
      port: 9552,
      routes: [{
        method: 'GET',
        path: '/health',
        auth: 'local',
        handler: async (_req, res, activeEntries) => res.json({ owners: activeEntries.size })
      }]
    }
  });

  function HealthNode(config) {
    RED.nodes.createNode(this, config);
    const k = rk.bind(this);
    const lease = k.internalServer.acquire(this.id, { node: this });
    k.track(lease.ready, { label: 'health listener' });
  }

  RED.nodes.registerType('redkern-gateway-health', HealthNode);
};
```

## Metrics source

When `init` receives `metrics: { contentType, metrics }`, each node holds at most one lease from `k.metrics.acquire()` at a time; it can release and reacquire it, and the lease is released automatically on close. Disabled nodes and nodes with invalid configuration cannot acquire it. The palette-level source registers on the first lease, unregisters on the last, and re-announces after `redkern:metrics:discover`. V1 accepts only Prometheus text 0.0.4. The metrics receiver/aggregator remains palette-owned rather than part of kit.

A plugin can acquire the same source with `rk.plugin({ id }).metrics.acquire()`. The returned release function is
idempotent and must be called by the plugin during its own cleanup; plugin contexts do not have a Node-RED close hook.
The plugin may release and reacquire its lease. Disabled palettes cannot acquire one.

## Circuit breaker

`createBreaker({ name, store, isFailure, ... })` returns a breaker whose `acquire()` yields a permit (`success`, `failure`, `ignore`) or a denial with `retryAfterMs`; `openError(denied)` builds a retryable `CIRCUIT_OPEN` error. Outcomes are counted per process; state is shared through `createMemoryBreakerStore()` or `createRedisBreakerStore(handle, { key })` from `@redkern/node-red-kit/redis`. A Redis outage falls back to process-local state. See spec section 7.1.

## Coordination primitives

`createCoord(handle.client)` from `@redkern/node-red-kit/redis` coordinates pods without a leader: `gcra` and `windowLimit` rate limits, `claim`/`commit`/`release` idempotency, `semaphore` with fencing tokens, `delayedQueue` with visibility timeouts, `tickLock` for one run per scheduled tick, and `casHash`/`readHash` for revisioned state updated together with queue items. Every key must contain one hash tag (`hashTag`), so each call stays in one Redis Cluster slot. Tests use `createFakeCoord({ clock: createVirtualClock(start) })` from `@redkern/node-red-kit/testing`. See spec section 8.1.

For atomic application-specific preconditions, `queueScriptLibrary` from `@redkern/node-red-kit/redis` is a Lua source string to prepend to a script passed to `defineScripts`. Its supported functions operate on the same queue as `delayedQueue`: `q_valid_types(base)`, `q_exists(base, id)`, `q_put_untagged(base, id, data, dueAtMs, attempts)`, `q_claim(base, count, visibilityMs, nowMs)`, `q_claimed(base, id, token)`, `q_remove(base, id)`, and `q_clear_untagged(base)`. `q_put_untagged` returns false when the id exists; `q_claimed` returns nil for a stale token or `{data, attempts, untagged}`; `q_claim` returns the same rows as the Redis queue claim; `q_remove` returns 0 or 1. `q_clear_untagged` is only for queues containing no tagged items and preserves the token sequence. Callers must validate arguments and key types before mutations and use Redis server time; all keys accessed by a script must be in the same Cluster slot. Lua errors do not roll back earlier writes. The queue's Redis key layout and metadata are not part of this contract.

Connection test, inspect, and the editor template are planned for 1.4.0 ([draft](docs/spec-1.4.0.md)).

## Redis client factory

The `@redkern/node-red-kit/redis` subpath exports `createRedisClient`, `classifyRedisError`, `defineScripts`, `hashTag`, `createRedisBreakerStore`, `createCoord`, and `queueScriptLibrary`. The palette passes its ioredis constructor; the kit does not install or import ioredis. The factory returns a lazy handle with `client`, `connect()`, `close()`, and synchronous `force()`. Role options disable offline command buffering and hidden command replay. Standalone and TLS Redis Cluster with failover and fault injection are integration-tested.

## Node-RED conventions

Use the message's passed `send` callback and preserve unrelated message properties. Use `node.send` only for source-node events. Always catch asynchronous failures through the returned promise path; do not call `node.error` for the same failure already sent through native `done(error)`. Status colors/shapes follow Node-RED and status text stays below 20 characters. System states take priority over `k.status()`: closing, then invalid configuration or disabled palette, then permanent startup failure, then internal-server failure, then starting, then the errorOutput counter; the requested status shows once none of these apply.

See the [JavaScript node guide](https://nodered.org/docs/creating-nodes/node-js), [status guide](https://nodered.org/docs/creating-nodes/status), and [packaging guide](https://nodered.org/docs/creating-nodes/packaging). The kit remains a library: it deliberately has no `node-red` package metadata or `node-red` keyword.

## Security and support

Report vulnerabilities through GitHub Private Vulnerability Reporting or to security@redkern.com; do not open a public issue for an unpatched vulnerability. For general support, use GitHub issues or support@redkern.com. See [SECURITY.md](SECURITY.md).