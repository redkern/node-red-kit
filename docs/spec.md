# @redkern/node-red-kit Specification

Revision: 2026-11-21. This revision adds the circuit breaker (section 7.1, release 1.2.0) and connection test, inspect, and editor template requirements (sections 6.1-6.3, release 1.3.0), and replaces the 2026-10-06 text. Normative Node-RED integration sources are listed in [standard.md](standard.md) and linked from [README.md](../README.md). This file is the requirement-ID source consumed by `check-req-ids`; implementation status is recorded separately in `verification.json`.

## 1. Purpose and boundaries

The kit is a CommonJS runtime library for independent redkern palettes. It has zero runtime, optional, and peer dependencies; no `node-red` package metadata/keyword; no registered node types, served editor resources, frontend bundle loaded by the runtime, global mutable state, process listeners, or private Node-RED/Express API use. The only editor code is the inert, build-time `./editor` template that palettes vendor into their own `resources/` (section 6.3). Palettes pass their own `RED` object and required drivers such as ioredis.

Runtime constructors call `RED.nodes.createNode(this, config)` before `rk.bind(this)`. Input handlers use the supplied `send`, preserve unrelated message fields, and delegate exactly-once native `done` to kit. The editor remains palette-owned; kit supplies only the vendored editor template and its browser contract. Test fixtures use the real Node-RED runtime and `node-red-node-test-helper`; mocks alone do not establish runtime compatibility.

## 2. Public API and architecture

`init(RED, options)` creates palette state without I/O. `rk.bind(node)` creates one node context per initialized runtime node; duplicate bind is rejected. `rk.plugin({ id })` returns a long-lived plugin context without node status, input, startup, close, or node-owned resource APIs. Module state is limited to pure functions/classes/immutable constants. Independently loaded package copies do not share closures.

The root export contains `init`, `names`, `instanceId`, `parseConfig`, `readEnv`, `readSettings`, `secureCompare`, `extractToken`, `requireSecret`, `backoff`, `sleep`, `retry`, `withTimeout`, `createLimiter`, `classifyError`, `createBreaker`, `createMemoryBreakerStore`, `ConfigError`, and `PublicError`. The `./redis` subpath contains `createRedisClient`, `classifyRedisError`, `defineScripts`, `hashTag`, and `createRedisBreakerStore`. The build-time `./editor` subpath contains `version`, `contract`, `files`, and `checkVendored` (section 6.3). `exports` also exposes `./package.json`; deep imports are unsupported. Types are generated from JSDoc and committed; consumer fixtures cover `node10`, `node16`, and `nodenext` resolution.

The normative contexts are:

```js
const rk = kit.init(RED, {
	domain: 'redis', settingsType: 'redkern-redis-config', params: {},
	enabledByDefault: true, redact: [], secrets: {}, metrics: undefined,
	internalServer: undefined, connectionTest: undefined, inspect: undefined
});

const k = rk.bind(node);
```

`rk` provides `names`, `config`, `enabled`, `disabledReason`, `bind(node)`, `plugin({ id })`, and `createRouteRegistry(route)`. `k` provides `configure`, `readSecret`, `requireSecret`, `secret`, `log`, `status`, `track`, `signal`, `onStart`, `onInput`, `onClose`, `metrics`, `internalServer`, `connectionTest`, and `inspect`. Optional services are `undefined` when not configured. Unsupported future-stage services/options fail explicitly; no silent no-op APIs.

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
- KIT-ARCH-6. `exports` exposes only `.`, `./redis`, `./editor`, and `./package.json`; internal deep imports fail. Runtime modules never require `./editor`. [lint]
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

## 6.1. Connection test

Editor "Test connection" for config nodes. Only the deployed configuration on the instance that serves the editor is tested; unsaved editor values and credentials never reach the runtime through this route.

```js
const rk = kit.init(RED, { domain: 'redis', connectionTest: { timeoutMs: 10000 } });

function RedisConfigNode(config) {
	RED.nodes.createNode(this, config);
	const k = rk.bind(this);
	k.connectionTest(async ({ signal }) => {
		await client.ping();
		return { server: 'redis 7.4', mode: 'cluster' };
	});
}
```

- KIT-CT-1. `init({ connectionTest: { timeoutMs } })` registers exactly one admin route `POST <routeBase>/connection/test` per rk with `permWrite`; `timeoutMs` is an integer 1000-60000, default 10000. Without the init option `k.connectionTest` is `undefined`; unknown options throw.
- KIT-CT-2. `k.connectionTest(fn)` may be called once per node, before or after startup; it registers the node id and is removed on close. A second call throws. Registration by a node with invalid configuration or in a disabled palette is accepted, but tests answer 409 `CONNECTION_NOT_READY` with sanitized `{ field, code, message }` issues or the disabled reason code.
- KIT-CT-3. The body is JSON `{ id }` with a non-empty string id of at most 64 characters; anything else is 400 `CONNECTION_BAD_REQUEST`. An id that is not registered on this instance, including when no node is registered, answers 404 `CONNECTION_NOT_DEPLOYED` (never the generic 503 `NO_ACTIVE_ENTRIES`).
- KIT-CT-4. At most one test per node id runs at a time; a concurrent request is 409 `CONNECTION_TEST_BUSY`. Closing the node aborts its running test.
- KIT-CT-5. `fn({ signal })` runs with an AbortSignal that aborts on timeout, client disconnect, or node close. Timeout answers 408 `CONNECTION_TEST_TIMEOUT`; kit does not claim the underlying I/O was cancelled.
- KIT-CT-6. Success answers 200 `{ ok: true, id, instanceId, latencyMs, details }`. `details` is a flat object of at most 20 keys matching `^[a-zA-Z][a-zA-Z0-9_]{0,39}$` with string (at most 200 code points), finite number, boolean, or null values; any other return value is a 500 with a logged `CONNECTION_DETAILS_INVALID`.
- KIT-CT-7. A `PublicError` from `fn` passes through. Any other failure answers 424 `{ error, code }`, where `error` is the redacted message truncated to 300 code points and `code` is the error's own code when it matches `^[A-Z][A-Z0-9_]{2,63}$`, otherwise `CONNECTION_FAILED`. Stack, cause, and driver objects are never returned.
- KIT-CT-8. A test must not change node status, emit messages, or reset the node's live connections; kit enforces the first two and the palette documents how `fn` obtains its connection. Every test is logged once with id, outcome code, and latency, without details.

## 6.2. Inspect

Read-only runtime views opened from the editor (stream lag, consumer groups, next runs). Data comes only from the instance that serves the editor, and every response says which.

```js
const rk = kit.init(RED, {
	domain: 'redis',
	inspect: {
		views: {
			streams: {
				title: 'Streams',
				permission: 'read',
				collect: async (entries, { node, signal }) => ({ tabs: [/* ... */] })
			}
		}
	}
});
// in a node constructor
k.inspect.add('streams', describe);
```

- KIT-INS-1. `init({ inspect: { views } })` registers one admin route `GET <routeBase>/inspect/<viewId>` per view. View ids match `^[a-z][a-z0-9-]{0,31}$`, `title` is a non-empty string of at most 60 code points, `permission` is `read` (default) or `data`, and `collect` is a function. Write permission and non-GET methods are rejected at init.
- KIT-INS-2. `k.inspect.add(viewId, value)` registers the node for an existing view once; unknown views or duplicates throw. Entries are removed on close. `k.inspect` is `undefined` without the init option.
- KIT-INS-3. The optional query `node` selects one registered node id; an unknown id is 404 `INSPECT_NOT_DEPLOYED`. Without `node`, `collect` receives all entries. No entries answers 200 with `empty: true` and no tabs, not 503.
- KIT-INS-4. `collect(entries, { node, signal })` receives an immutable map snapshot and the request signal; it uses the route handler timeout. Its result is the model below; kit adds `version`, `title`, `view`, `instanceId`, and `generatedAt`.
- KIT-INS-5. Model v1: `{ tabs, notes?, refreshMs? }`. At most 8 tabs; each tab has a unique `id`, a `label`, and `kind` `table` (`columns`, `rows`) or `kv` (`items`). Tables have at most 12 columns `{ key, label, type }` and 500 rows; kv tabs at most 50 items `{ label, value, type }`. Types are `text`, `number`, `integer`, `bytes`, `durationMs`, `timestamp`, `status`, and `code`; `status` values are `ok`, `warn`, `error`, or `idle`. Strings are at most 500 code points. `refreshMs` is an integer of at least 2000.
- KIT-INS-6. Kit validates the model: rows beyond the limit are dropped with `truncated: true` and `total`, over-long strings are truncated, and any other violation is a 500 with a logged `INSPECT_MODEL_INVALID`. The whole response passes the request redaction snapshot.
- KIT-INS-7. Views never mutate runtime state. A view that exposes message content, keys, or payload samples must declare `permission: 'data'`. [review]
- KIT-INS-8. Inspect routes share the admin route contract (KIT-AUTH-4, KIT-HTTP-1/4/11/12).

## 6.3. Editor template

Shared browser code for the Test connection button and the Inspect dialog, styled by the redkern design code and vendored into each palette at build time.

- KIT-ED-1. The package ships `editor/redkern-editor.js` and `editor/redkern-editor.css` as inert files. `require('@redkern/node-red-kit/editor')` returns frozen `{ version, contract: 1, files: { js, css }, checkVendored(dir) }` with absolute paths; it performs no I/O on load and is never required by runtime modules. [lint]
- KIT-ED-2. Palettes copy both files into their own `resources/` directory with a build script and load them from their editor `.html` through `resources/<package>/redkern-editor.js`; CI fails when `checkVendored` reports missing or changed files against the installed kit version. [palette]
- KIT-ED-3. The script is a strict-mode IIFE that defines `window.RedkernEditor.v1` (frozen). When several palettes load copies, the highest minor version of the same contract wins; a lower or equal version leaves the existing object untouched. CSS is injected once per version from the script, and every class uses the `redkern-ed-` prefix.
- KIT-ED-4. `v1.connectionTest({ routeBase, nodeId, button, result, labels })` binds a button in a config-node edit dialog, posts JSON to the relative admin path, disables the button while running, and renders success details or the error code and message. The result area always states that the deployed configuration of the reporting instance was tested; new nodes show the not-deployed message without a request.
- KIT-ED-5. `v1.inspect({ routeBase, view, nodeId, labels })` opens a modal with tabs, renders tables and kv items by type, shows the reporting instance in the footer, and offers manual refresh and optional auto-refresh no faster than `refreshMs` or 2000 ms; it never runs two requests at once and stops all timers on close.
- KIT-ED-6. `v1.table(config)` and `v1.dialog(config)` are the public building blocks used by `inspect`; they render all data through text nodes and never through HTML strings, `eval`, or inline handlers.
- KIT-ED-7. The template uses only public editor APIs (jQuery, jQuery UI dialog, `RED.notify`, relative admin URLs so `httpAdminRoot` works) and Node-RED theme CSS variables with fallbacks. Built-in strings are English and every one is overridable through `labels`.
- KIT-ED-8. Editor code is tested in a DOM environment within the kit coverage gate; jsdom and jQuery are development dependencies only. [CI]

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

- KIT-BRK-1. `createBreaker(options)` validates options synchronously and rejects unknown keys. `name` matches `^[A-Za-z0-9._:-]{1,64}$`; `store` and `isFailure` are required; there is no implicit failure classification.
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
- KIT-MET-1. Metrics source is rk-owned and refcounted with node-owned acquire/release.
- KIT-MET-2. Version 1 accepts Prometheus text 0.0.4 and rejects OpenMetrics.
- KIT-MET-3. Sources use sourceId and versioned `redkern:metrics:*` events with safe rediscovery.
- KIT-MET-4. Kit does not depend on prom-client or aggregate scrapes; receiver owns duplicate metric checks. [review]

## 9. Node-RED creation rules

- KIT-NR-2 through KIT-NR-5 apply to palette repositories. The kit ships no node types or editor resources; kit releases record these requirements as not applicable only when `check:pack` confirms that boundary and the palette checklist remains required for each consuming palette.

- KIT-NR-1. The real-runtime fixture calls `RED.nodes.createNode` before bind and verifies input/send/done behavior. Palette node names match across runtime/editor/help/template as checked by the palette checklist. [CI]
- KIT-NR-2. Palette node input/output counts, editor outputs, wires and error-output placement remain consistent. [palette]
- KIT-NR-3. Palette config nodes use `category: 'config'`, no flow ports, documented config references, missing-reference handling, and shared resource ownership. [palette]
- KIT-NR-4. Palette editor JS is strict-mode IIFE; credentials are not copied into flow properties; runtime validation remains authoritative. [palette]
- KIT-NR-5. Palette help describes inputs, each output, payload types, message changes, queue/order/error semantics, and credential prerequisites. [palette]
- KIT-NR-6. The kit package rejects Node-RED palette metadata/keyword, registers and serves no editor resources, and ships editor code only as the inert `editor/` template behind `./editor`; palette package metadata is checked by the palette checklist. [CI]
- KIT-NR-7. Integration uses the real Node-RED runtime/test-helper for node construction, input/send/message semantics, and runtime credentials; kit unit tests exercise public settings/admin APIs. Palette repositories test editor, deploy, and config-node workflows through the palette checklist. [CI]

## 10. Release, evidence and stages

Node.js minimum is 22. Node-RED support target is `>=4.1.0 <6.0.0`, published only for combinations actually tested and consistent with engine requirements. Kit has zero runtime dependencies and 100% executable line/branch coverage. TypeScript is pinned exactly; declarations are generated and committed from JS/JSDoc. Package files use strict whitelist/exports, changelog, public scoped access, exact repository metadata and provenance policy.

`docs/verification.json` maps each requirement to a stage and actual test/CI/lint/review evidence. Test evidence must correspond to assertions; skipped/todo/failing tests do not pass. Future-stage items remain explicitly deferred until RC; stable has no deferred requirements.

Stages: `alpha.1` init/bind/plugin, naming, config, secrets, resilience, async, logging, lifecycle, Node-RED conventions and standard; `alpha.2` auth/HTTP/metrics; `beta.1` Redis; `rc.1` API freeze and full matrix; `1.0.0` kit publishes before first stable palette. A release gate blocks on unavailable runtime/tooling evidence rather than claiming it passed.

## 11. Current stage evidence

The complete target remains larger than this implementation. See [verification.json](verification.json) for implemented, deferred, and failing evidence; this document is not a claim that alpha.1 acceptance is already complete.