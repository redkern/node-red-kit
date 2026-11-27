# @redkern/node-red-kit 1.4.0 Draft

Parked requirements for release 1.4.0 (moved from the 1.3.0 draft when 1.3.0 shipped the `onInput` `onError` callback alone). They move into [spec.md](spec.md) when 1.4.0 work starts; until then they are outside the requirement gate and do not block 1.3.0.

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

