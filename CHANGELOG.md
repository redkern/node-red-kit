# Changelog

## 1.7.0 - 2026-12-10

- Roll back metrics source ownership and discovery listeners when registration fails.
- Allow an explicit queue-full error code and a local-only root alias for internal routes.

## 1.6.0 - 2026-12-10

- Allow plugins to acquire and explicitly release a configured metrics source.

## 1.5.1 - 2026-12-08

- Admin route handlers receive the authenticated server `request.user` in the normalized request.
- No client body fields or untrusted identity fields are added to the normalized route request.

## 1.5.0

- Expose composable delayed-queue Lua operations for atomic application-specific guards.

## 1.4.0 - 2026-11-28

- Bound nodes expose `k.trace.extract` and `k.trace.inject` for message-scoped W3C traceparent version 00 propagation.

## 1.3.0 - 2026-11-27

Adds the `onInput` `onError` callback. No breaking changes to 1.2.0 APIs.

- Limiter: share one abort listener per queued signal and use a FIFO Set for constant-time removal. Large queues no longer register thousands of listeners on the same signal; cancellation and close still reject queued work without interrupting active tasks.
- KIT-ASYNC-7: `k.onInput` accepts `onError(error, { stage, code })`, called exactly once per rejected or failed message regardless of `errorOutput`. Stages: `config`, `startup`, `startup_queue`, `queue`, `handler`, `close`. Palettes can count `INPUT_QUEUE_FULL` rejections directly instead of deriving them from `stats().errors`. Callback errors are caught and logged as `INPUT_ON_ERROR_FAILED`; errorOutput routing and native `done(err)` are unchanged.
- `onInput` options are now typed (`InputOptions`, `InputErrorStage`) in the published declarations.
- `createLimiter` (and so `onInput`): the queue is a Set and queued tasks share one abort listener per signal, so enqueue, dequeue, and abort no longer scan the whole queue. FIFO order and results are unchanged.
- Connection test, inspect, and the editor template move to the 1.4.0 draft in `docs/spec-1.4.0.md`.

## 1.2.0 - 2026-11-23

Adds the circuit breaker and Redis coordination primitives for multi-pod palettes. No breaking changes to 1.1.0 APIs.

- KIT-BRK: `createBreaker` circuit breaker with closed/open/halfOpen states, failure-rate and consecutive-failure trips, bounded half-open probes, exponential open period, generation-checked permits, `onStateChange`, `forceOpen`, `reset`, and `snapshot`. Stores: `createMemoryBreakerStore` and `createRedisBreakerStore` (`./redis`, one hash with Lua CAS, expiring probe slots, process-local fallback on Redis outage).
- KIT-CRD: `createCoord(client)` (`./redis`) with `gcra`, `windowLimit`, `claim`/`commit`/`release`, `semaphore` with fencing tokens, `delayedQueue` with visibility timeouts and tags, `tickLock`, `casHash`, and `readHash`. All decisions run in Lua with Redis `TIME`, every key carries one hash tag, and key formats are a documented contract. Requires Redis 6.2 or newer.
- New `./testing` subpath: `createVirtualClock` and `createFakeCoord`, an in-memory coord that passes the same contract suite as Redis standalone and Redis Cluster.
- Connection test, inspect, and the editor template move to the 1.3.0 draft in `docs/spec-1.3.0.md`.

## 1.1.0 - 2026-11-19

Specification-compliance release. Several changes tighten unsafe behavior; review the migration notes before upgrading a palette.

Security and behavior fixes:

- KIT-SEC-6: managed input, startup, track, close, and HTTP operations now take a redaction snapshot at start. A password released by a config node while a consumer operation is in flight is still masked in `done(err)`, `msg.error`, logs, and HTTP responses. Late settlements are logged only as `LATE_OPERATION_COMPLETED`/`LATE_OPERATION_FAILED` with an operation ID.
- KIT-HTTP-6: an internal listener can no longer mix `auth: 'local'` and token routes. This reverts the 1.0.1 change. Migration: give every route on an exposed (token) listener its own token, or keep loopback-only routes on a separate local-only palette listener.
- KIT-AUTH-4: without `adminAuth`, admin routes are registered and answer 503 `ADMIN_AUTH_REQUIRED` instead of being absent (404). The missing-adminAuth and admin-disabled reasons are each logged once per context.
- KIT-HTTP-7: an acquire that arrives while the last lease is closing the internal listener now waits for the close instead of racing it; the releasing node no longer hangs until its close deadline.
- KIT-HTTP-4: an admin handler that throws AbortError while the client is still connected now gets a controlled 500 instead of no response.
- KIT-AUTH-3: `requireSecret` treats an unexpanded `${VAR}` placeholder as a missing secret.
- KIT-LOG-5: closing, invalid configuration/disabled palette, permanent startup failure, internal-server failure, starting, and the errorOutput counter are now prioritized overlays; `k.status()` no longer hides them.
- KIT-MET-1: a node can release and reacquire its metrics lease.
- Nodes with invalid configuration can no longer acquire metrics or internal-server leases.
- KIT-RDS-3/4/5: a blocking connection with a finite `commandTimeout` requires a finite `blockMs` (BLOCK 0 is rejected); subscribers reject `commandTimeout`; TLS clusters resolve startup hostnames without converting them to IPs (`dnsLookup` passthrough); reconnect strategies use exponential backoff with jitter; unknown options, URL-style hosts, `checkServerIdentity` overrides, and connection names with whitespace or control characters are rejected.
- KIT-SEC-5: field-name masking now covers `x-api-key`, `proxy-authorization`, `credentials`, and any field ending in password, passphrase, token, secret, apiKey, privateKey, authorization, or cookie.

Contract corrections:

- `classifyError` returns `stop` for AbortError (was `abort`), as the specification defines.
- KIT-CFG-2: schemas reject unknown options, `min`/`max` on bool/enum, `values` on non-enum fields, and non-boolean `required`; `bool` accepts only booleans, 0/1, and strings.
- KIT-CFG-8: palette parameters cannot redeclare automatic `<secret>Token` parameters; `init` rejects unknown options.
- KIT-CFG-7: `disabledReason` for an invalid enabled value has the `{ code, message, issues }` shape.
- KIT-HTTP-12: admin and internal routes accept a per-route `handlerTimeoutMs`; late facade writes after a timeout are ignored.
- KIT-RES-1/RES-3: `backoff` no longer returns NaN for `initial: 0` or after exponent overflow; `retry` keeps the original error as `cause` when `retryOn` throws and tolerates `null` rejections; `track` tolerates empty rejections.
- errorOutput keeps a sanitized message for non-Error throws instead of a generic text.

## 1.0.1 - 2026-10-09

- Allow loopback-only and token-authenticated internal routes to share one listener; local authorization always checks the peer socket address.

## 1.0.0 - 2026-10-07

- Add auth primitives and fail-closed admin route registry.
- Add reference-counted Prometheus text 0.0.4 metrics source registration and discovery.
- Add standalone/cluster Redis client factory APIs without a runtime ioredis dependency.
- Add Node-RED 4.1/5 runtime and credential-redaction integration tests.
- Add immutable runtime state checks, Node-RED status recovery overlays, and Redis reconnect/cluster failover handling.
- Add a six-node TLS Redis Cluster and Toxiproxy release integration gate.
- Add pinned CI/release workflows, pack/requirement checks, and consumer declaration tests.
- Tighten startup/input deadlines, close draining, and secret redaction.

## 1.0.0-alpha.1 - 2026-10-06

- Add domain naming and instance identity helpers.
- Add typed config parsing and namespaced environment/settings readers.
- Add backoff, retry, timeout, abortable sleep, and bounded concurrency helpers.
- Add palette, node, and plugin contexts with logging, status, input handling, and lifecycle management.