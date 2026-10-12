# Test Coverage Plan

> **Historical snapshot — superseded 2026-08-04.** This document preserves dated test-plan evidence.
> For current priorities and open/closed status, use
> [`REMEDIATION_PLAN_2026-08-03.md`](../../REMEDIATION_PLAN_2026-08-03.md) for current repository-wide status.

> **STATUS: COMPLETED.** Every task below (A1–A4, B1, C1–C4) has been executed. `protocol` and `ui`
> now have full test suites and tooling, and all the named new test files exist. The "Current state
> (2026-07-13)" figures below are the pre-work baseline, kept as the record; completion-checkpoint numbers
> (2026-07-17, after the schema-gaps work): **bbd 688 tests, protocol 8 tests, ui 454 tests /
> 69 files** (all green). Follow-up UI-coverage work is tracked in `UI_COVERAGE_PLAN.md` (also
> completed — 70% floor now enforced).

Plan for closing the remaining test gaps in this repo. Written to be executed by
independent agents (Opus 4.8): each task below has a self-contained prompt with all the
context needed, plus verification steps and done-criteria. A human (or an orchestrating
agent) can run tasks in the stated order and check the "Done when" boxes.

## Historical baseline (2026-07-13)

- `packages/bbd` (the daemon — nearly all logic lives here): **76 test files, 448 tests,
  all passing.** _(Baseline as of 2026-07-13; now 94 test files / 688 tests — see status header.)_
  Recent additions covered the upload/background/avatar routes, wire
  serializers, security headers, log buffer, FCM RS256 signer, and the Private-API call
  helper.
- `packages/protocol` (frozen v1 wire contract): **no tests, no test script.** _(Baseline —
  Task B1 has since added a `test` script + `test/envelope.test.ts` and `test/helper.test.ts`,
  8 tests.)_
- `packages/ui` (React admin SPA, Vite + Mantine 7 + Redux Toolkit): **no tests, no test
  tooling at all.** _(Baseline — Phase C has since wired Vitest + jsdom + Testing Library with
  69 test files / 454 tests and a 70% coverage floor.)_
- `packages/server` (thin Electron shell) and `packages/rcs-sidecar` (Go; has
  `bridge_test.go` / `normalize_test.go`): out of scope for this plan.

### Remaining untested bbd modules worth covering

| Module | Why it matters |
|---|---|
| `src/webhooks/DrizzleWebhookStore.ts`, `src/scheduled/DrizzleScheduledMessageStore.ts` | The PRODUCTION persistence for webhooks/scheduled messages. Existing tests only exercise the `InMemory*` stores, so a SQL/mapping bug ships untested. |
| `src/data/imessage/StatsReader.ts` | Home-screen stats; must degrade to 0 (not crash) on schema drift. |
| `src/api/staticUi.ts` | Serves the SPA with a path-traversal guard + SPA fallback + CSP on HTML. Security-relevant. |
| `src/api/firebaseSetupRoutes.ts` | Unauthenticated OAuth loopback endpoint; refuses off-host callers (audit S12). Security-relevant. |
| `src/notifications/WebPushProvider.ts` | Small provider seam over the web-push transport. |
| `src/findmy/decrypt/*` + `src/findmy/paths.ts`, `macosVersion.ts`, `cacheReader.ts`, `FindMyKeyManager.ts` | The Find My cache decryption pipeline (ported from upstream PR #810). Pure-ish logic + key handling, currently zero coverage. |

### Deliberately NOT covered (don't write tests for these)

- Thin OS wrappers whose behavior IS the syscall: `MacContactsSource`,
  `MacPermissions`, `OsascriptRunner`, `backupExclusion`, `electron-adapter`.
- Entry points / composition-only files: `index.ts`, `main.ts`, `daemon-entry.ts`,
  `bootstrap/daemon.ts` (already exercised by `backendSmoke.test.ts`).
- Drizzle table definition files (`tables.ts`, `rcsTables.ts`) — covered via the stores.
- `packages/server` (Electron shell) — no test seam; would need Playwright/E2E, separate effort.

---

## Shared context — paste into EVERY bbd agent prompt

> You are working in `/Users/munkle/github/BB/bluebubbles-server`, an npm-workspaces
> monorepo. Tests for the daemon live in `packages/bbd/test/*.test.ts` and use the
> **Node built-in test runner** (`node:test` + `node:assert/strict`) executed via
> `tsx` — NOT jest/vitest. One test file per source module, named after it
> (`src/foo/bar.ts` → `test/bar.test.ts`).
>
> House style (match it exactly — read 2–3 existing test files first):
> - Import the module under test from `../src/...` with NO file extension.
> - Hand-rolled fakes over mocking libraries. Inject seams the constructors already
>   expose (`fetchImpl`, `now`, injected loggers). Never monkey-patch module internals.
> - Silent logger: `const silent = createConsoleLogger("t", { level: "fatal" });`
>   (from `../src/core/logger`).
> - Temp dirs: `fs.mkdtempSync(path.join(os.tmpdir(), "bbd-<topic>-"))` or the
>   `tmpDir()` helper pattern in `test/rcsAttachmentRoutes.test.ts`.
> - HTTP routes are tested with `Fastify()` + `app.inject()` — no real sockets.
> - Test names are sentences describing the CONTRACT ("resolve refuses a path outside
>   the attachments root (traversal guard)"), and reference audit IDs (S9, F8, …) when
>   the behavior exists because of `analysis.md` findings.
> - Do NOT add any npm dependency. Do NOT modify files under `src/` — if a test reveals
>   a real bug, write the failing test, mark it `test.skip` with a comment explaining
>   the suspected bug, and REPORT it in your final message instead of fixing it.
>
> Verification (required before you declare done):
> 1. `cd packages/bbd && npx tsx --test test/<your-file>.test.ts` — your file passes.
> 2. `npm test -w @bluebubbles/bbd` from the repo root — the FULL suite passes
>    (`fail 0`).
> 3. `npm run lint -w @bluebubbles/bbd` and `npx tsc --noEmit -p packages/bbd/tsconfig.json`
>    — both clean (the tsconfig includes `test/`).
> Report the final pass/fail counts in your summary.
>
> Known environment gotcha: if tests fail with `ERR_DLOPEN_FAILED` /
> `NODE_MODULE_VERSION` mismatch on `better-sqlite3`, run
> `cd node_modules/better-sqlite3 && npm run build-release` (plain `npm rebuild` may
> keep a stale prebuilt binary), then re-run. This is safe: the Electron build re-runs
> `electron-rebuild` itself.

---

## Phase A — bbd gaps (tasks are independent; run in parallel if desired)

### Task A1 — Drizzle stores (webhooks + scheduled messages)

**New file:** `packages/bbd/test/drizzleStores.test.ts`

**Prompt:**

> [Shared context above.]
>
> Write `packages/bbd/test/drizzleStores.test.ts` covering
> `src/webhooks/DrizzleWebhookStore.ts` and
> `src/scheduled/DrizzleScheduledMessageStore.ts`. Both constructors take a `dbPath`
> string and create their own better-sqlite3 database + table (`new Database(dbPath)`),
> so point them at a file inside a fresh temp dir — one DB file per test.
>
> First read: both source files end-to-end; the interfaces they implement
> (`WebhookStore` in `src/webhooks/Webhook.ts`, `ScheduledMessageStore` in
> `src/scheduled/ScheduledMessage.ts`); and `test/webhooks.test.ts` +
> `test/scheduled.test.ts` to see the store contracts the InMemory twins already
> satisfy.
>
> Cover, for each store:
> 1. Round-trip: `create` → `list`/`get` returns what went in, with a generated id and
>    `createdAt`.
> 2. **Persistence across instances**: create with store #1, open a NEW store on the
>    same `dbPath`, verify the data is still there (this is the whole reason the
>    Drizzle variant exists).
> 3. Delete/update paths: webhook `remove` (both existing and unknown id);
>    scheduled-message status transitions (`markSent` / error paths — read the
>    interface for exact method names).
> 4. Field fidelity edge cases: webhook `events` is stored as a serialized column —
>    verify an array with several event names (and `"*"`) round-trips exactly;
>    verify a webhook `secret` of `null`/absent round-trips as such.
> 5. Whatever ordering guarantee `list` documents (read the source; if it orders by
>    `created_at`, prove it with rows created out of order).

**Done when:** file passes; full suite + lint + typecheck green; both stores exercised
against real SQLite files, including the cross-instance persistence test.

### Task A2 — StatsReader + WebPushProvider (small seams)

**New files:** `packages/bbd/test/statsReader.test.ts`, `packages/bbd/test/webPushProvider.test.ts`

**Prompt:**

> [Shared context above.]
>
> Two small modules, one task.
>
> **1. `src/data/imessage/StatsReader.ts`** → `test/statsReader.test.ts`.
> The constructor takes an open better-sqlite3 `Database`. Read
> `test/schema.test.ts` and `test/reader.test.ts` first — they already build minimal
> in-memory chat.db fixtures (`new Database(":memory:")` + `CREATE TABLE` +
> inserts); reuse that fixture style.
> Cover: (a) each public stat method returns correct counts against a small seeded
> DB; (b) **schema-drift degradation** — against an EMPTY database (no tables at
> all), every method returns its documented zero/empty fallback instead of throwing
> (that `#safe` wrapper is the module's reason to exist); (c) any date/media-type
> filtered queries with rows on both sides of the boundary (read the source for the
> full method list first).
>
> **2. `src/notifications/WebPushProvider.ts`** → `test/webPushProvider.test.ts`.
> It wraps an injected `WebPushTransport` function and implements
> `NotificationProvider` returning `Result` (`src/core/result.ts`). Cover: (a) `send`
> serializes the payload as `JSON.stringify({type, data})` and passes the device's
> subscription + urgency through to the transport; (b) a transport rejection comes
> back as `err(...)` — NOT a throw; (c) whatever urgency mapping the source
> implements (read it; if urgency derives from payload type, test both values).
> Read `test/webpush.test.ts` and `test/notifications.test.ts` first for the fake
> style and the `Result` assertion helpers used elsewhere.

**Done when:** both files pass; full suite + lint + typecheck green; the empty-DB
degradation case is explicitly tested.

### Task A3 — Static UI server + Firebase OAuth callback routes

**New files:** `packages/bbd/test/staticUi.test.ts`, `packages/bbd/test/firebaseSetupRoutes.test.ts`

**Prompt:**

> [Shared context above.]
>
> Two Fastify-mounted routes, both tested with `app.inject()`. Read
> `test/chatBackgroundRoutes.test.ts` and `test/contactAvatarRoutes.test.ts` first —
> your files should look like siblings of those.
>
> **1. `src/api/staticUi.ts`** (`serveStaticUi(app, dir)`) → `test/staticUi.test.ts`.
> Build a temp dir with `index.html`, `assets/app.js`, `logo.png`. Cover:
> (a) `/` and any unknown SPA route (`/settings/foo`) serve `index.html` with
> `Content-Type: text/html` AND the security headers (`Content-Security-Policy`,
> `X-Frame-Options: DENY` — audit S9); (b) a real asset is served with the right MIME
> (`.js` → `text/javascript`, `.png` → `image/png`) and NO CSP header on non-HTML;
> (c) **path traversal**: `/../secret.txt` and `/%2e%2e/secret.txt` (the route
> decodeURIComponents first) must NOT escape the root — create a sibling file outside
> the dir and prove it falls back to index.html rather than serving it;
> (d) `/api/...` and `/socket.io...` fall through via `callNotFound()` (register a
> stub `app.get("/api/v1/ping")` BEFORE calling `serveStaticUi` and verify it still
> answers; an unregistered `/api/x` 404s); (e) missing `index.html` → plain 404.
>
> **2. `src/api/firebaseSetupRoutes.ts`** → `test/firebaseSetupRoutes.test.ts`.
> The route is `GET /oauth/callback`, intentionally unauthenticated but
> **loopback-only** (audit S12). Read the whole source first, plus
> `isLoopback` in `src/api/fastifyAdapter.ts` and the `FirebaseSetupService` method
> it calls (fake the service with a minimal object cast, like the `ChatReader` fake
> in `test/chatBackgroundRoutes.test.ts`). Use `app.inject({ remoteAddress: ... })`
> to control the caller IP. Cover: (a) a non-loopback IP gets a plain 404 and the
> service is NEVER invoked; (b) loopback + `?code=...&state=...` kicks off
> provisioning (assert the fake received code/state) and returns an HTML page with
> the security headers; (c) `?error=access_denied` renders the failure page WITHOUT
> invoking provisioning; (d) missing code/state → whatever the source does (read it;
> assert that exact contract).

**Done when:** both files pass; full suite + lint + typecheck green; traversal and
off-host cases are covered.

### Task A4 — Find My decrypt pipeline

**New files:** `packages/bbd/test/findmyDecrypt.test.ts`, `packages/bbd/test/findmyKeyManager.test.ts`

**Prompt:**

> [Shared context above.]
>
> This is the largest gap: `src/findmy/decrypt/plistUtils.ts`, `localStorage.ts`,
> `localStorageReader.ts`, `fmfReader.ts`, `cache.ts`, plus `src/findmy/paths.ts`,
> `macosVersion.ts`, `cacheReader.ts`, and `src/findmy/FindMyKeyManager.ts`. Read ALL
> of them before writing anything, plus `test/transcriptBackground.test.ts` (it shows
> the `/usr/bin/plutil` trick for minting real binary plists in tests — reuse that
> helper) and `test/secretStore.test.ts` (key-handling test style).
>
> Split into two files:
>
> **`test/findmyDecrypt.test.ts`** — the pure(ish) pipeline:
> - `plistUtils.parsePlistBuffer`/`parsePlistFile`: parses BOTH a binary plist
>   (minted via plutil) and an XML plist; junk bytes → rejects/throws per source.
> - `macosVersion.ts`: whatever parsing it does — feed it representative version
>   strings (pre-14.4, 14.4+, macOS 15/26) and assert the branch the daemon cares
>   about. If it shells out, check for an injectable seam first; if there is none,
>   test only the pure parsing helpers it exports.
> - `paths.ts`: assert the derived paths land under the expected `~/Library/...`
>   locations for a fake home (inject/override `HOME` via the function args if
>   supported — read the source; do NOT test by touching the real home dir).
> - Decryption (`cache.ts` / `localStorage.ts` / readers): these decrypt AES-GCM
>   beacon caches. Generate a **synthetic fixture**: create a random 32-byte key,
>   encrypt a tiny known plist with the SAME algorithm/layout the source expects
>   (read the source to get nonce/tag layout exactly), then assert round-trip
>   decrypt. Also cover: wrong key → clean error (not a crash); truncated/garbage
>   ciphertext → clean error. If the on-disk record layout turns out to be too
>   underspecified to synthesize faithfully, test the layers you CAN isolate and
>   report exactly what needs a captured real fixture — do not fake success.
>
> **`test/findmyKeyManager.test.ts`** — `FindMyKeyManager`:
> import/validation of the three keys (LocalStorage/FMIP/FMF): valid key files are
> imported into the config dir (use a temp config dir), invalid/missing report
> `invalid`/`missing` per the `import-findmy-keys` contract, status reporting
> (`present`/`valid` flags) matches what's on disk. Check file permissions on
> imported keys if the source sets them (audit-S8 style: owner-only).

**Done when:** both files pass; full suite + lint + typecheck green; any layer that
could not be tested without a real captured fixture is explicitly listed in the
summary (with what to capture and how).

---

## Phase B — protocol package

### Task B1 — envelope + helper-frame tests, and a test script

**New files:** `packages/protocol/test/envelope.test.ts` (+ package.json edit)

**Prompt:**

> You are in `/Users/munkle/github/BB/bluebubbles-server`. `packages/protocol` is the
> FROZEN v1 wire contract shared by daemon and clients ("thousands of deployed clients
> depend on it byte-for-byte") — it currently has a `typecheck` script but NO tests.
> `tsx` is available from the workspace root (hoisted), so mirror bbd's runner: add
> `"test": "tsx --test test/**/*.test.ts"` to `packages/protocol/package.json`
> (do NOT add dependencies).
>
> Read `src/v1/envelope.ts`, `src/v1/entities.ts`, `src/helper/index.ts`, and
> `src/index.ts` first. Most of `entities.ts` is compile-time-only types — do not
> write vacuous tests for pure types. Test the RUNTIME exports:
> - `success(data)` → exactly `{ status: 200, message, data }` with the default
>   message constant; a custom message passes through.
> - `failure(status, message, error)` → exact shape; the `error` key is ABSENT (not
>   undefined-valued) when not provided — byte-for-byte JSON matters here, so assert
>   with `deepEqual` against object literals AND `Object.keys(...)`.
> - `ResponseMessage` constants: assert the exact strings for the ones the daemon
>   sends (`SUCCESS`, `UNAUTHORIZED`, `FORBIDDEN`, `NOT_FOUND`, `BAD_REQUEST`,
>   `SERVER_ERROR`) — these are frozen wire values; a rename must fail a test.
> - Any runtime helpers/guards exported from `src/helper/index.ts` (read it; test
>   what actually executes).
>
> Verify: `npm test -w @bluebubbles/protocol` passes, `npm run typecheck -w
> @bluebubbles/protocol` stays clean, and the bbd suite (`npm test -w
> @bluebubbles/bbd`) still passes untouched.

**Done when:** protocol has a working `npm test` with the frozen-contract assertions.

---

## Phase C — UI layer (Vite + React 18 + Mantine 7 + Redux Toolkit)

Order matters here: **C1 must land first**; C2–C4 are then independent.

### Task C1 — test infrastructure (Vitest)

**Prompt:**

> You are in `/Users/munkle/github/BB/bluebubbles-server`, an npm-workspaces monorepo.
> At the 2026-07-13 baseline, `packages/ui` was a Vite + React 18 + TypeScript SPA (Mantine 7,
> Redux Toolkit, react-router HashRouter) with no test tooling. This completed task set up
> **Vitest** (the natural
> fit for a Vite app — reuses `vite.config.ts` resolution):
>
> 1. `npm install -D -w @bluebubbles/ui vitest jsdom @testing-library/react
>    @testing-library/user-event @testing-library/jest-dom` (add `@testing-library/dom`
>    if peer-required). Touch nothing outside `packages/ui` except the root lockfile.
> 2. Add a `test` block to `packages/ui/vite.config.ts` (Vitest reads it):
>    `environment: "jsdom"`, `globals: false` (import from `vitest` explicitly, matching
>    the repo's explicit-import style), `setupFiles: "./src/test/setup.ts"`. IMPORTANT:
>    the existing `resolve.alias` for `app` and `lib` must keep working in tests —
>    they mirror `tsconfig.json`'s `baseUrl: ./src`.
> 3. Create `src/test/setup.ts` that imports `@testing-library/jest-dom/vitest` and
>    stubs what Mantine 7 needs under jsdom: `window.matchMedia`, `ResizeObserver`,
>    and `Element.prototype.scrollIntoView`.
> 4. Create `src/test/testUtils.tsx` exporting (a) `renderWithProviders(ui)` that wraps
>    in `MantineProvider` (import the app theme from `src/theme.ts`) and a fresh Redux
>    store built the same way as `src/app/store.ts` (import the real slice reducers,
>    but construct a NEW store per call — never the app singleton); (b) re-exports of
>    testing-library helpers.
> 5. Add scripts to `packages/ui/package.json`: `"test": "vitest run"`,
>    `"test:watch": "vitest"`. Also update the ROOT `package.json` if it has a
>    combined test convention (check first; if the root has no test script, leave it).
> 6. Prove the setup with ONE smoke test, `src/app/utils/NumberUtils.test.ts`:
>    `formatNumber(999)` → `"999"`, `formatNumber(1500)` → `"1.5k"` (read
>    `NumberUtils.ts` — it uses numeral's `0.0a` format above 1000; assert the actual
>    output, run it to check casing of the suffix).
>    Convention for all UI tests: co-locate as `<name>.test.ts(x)` next to the source.
> 7. One repo gotcha: `src/app/slices/ConfigSlice.ts` imports `lib/apiClient`, which
>    imports `socket.io-client` and touches `window.bbShell` — your setup must not
>    crash importing it (jsdom provides `window`; verify by importing the slice in a
>    trivial test if unsure).
>
> Verify: `npm test -w @bluebubbles/ui` passes; `npm run build -w @bluebubbles/ui`
> still builds (the test config must not break the prod build); the bbd suite is
> untouched (`npm test -w @bluebubbles/bbd` still green). Report exact versions
> installed.

**Done when:** `npm test -w @bluebubbles/ui` runs green with the smoke test, and the
production build still works.

### Task C2 — apiClient + utils

**Prompt:**

> [Requires C1 merged. You are in `/Users/munkle/github/BB/bluebubbles-server`;
> UI tests use Vitest + jsdom, co-located `*.test.ts` files, helpers in
> `packages/ui/src/test/`. Run with `npm test -w @bluebubbles/ui`.]
>
> **1. `src/lib/apiClient.ts`** → `src/lib/apiClient.test.ts`. Read the whole file
> first. It routes `invoke(channel, data)` two ways: channels in `SHELL_CHANNELS` go
> to `window.bbShell.invoke`; everything else POSTs to `/api/v1/admin/command` with
> the `x-bbd-local-auth` header when `window.bbShell.localAuth` is set. Stub
> `globalThis.fetch` with `vi.stubGlobal` and set/unset `window.bbShell` per test
> (clean up in `afterEach`). Cover: (a) a data channel POSTs the right URL/body shape
> and unwraps the envelope's `data`; (b) an error envelope (non-2xx `status` in the
> body) surfaces the way the source implements it (read it — throw vs return; assert
> that contract); (c) a `SHELL_CHANNELS` channel calls `window.bbShell.invoke` and
> does NOT hit fetch; (d) shell channel without `window.bbShell` present → the
> documented fallback (read the source); (e) the local-auth header is present when
> the token exists and absent otherwise. Do NOT test the Socket.IO half if it needs
> a live socket — cover only what can be driven through injected/stubbed seams, and
> say so in your summary.
>
> **2. `src/app/utils/GenericUtils.ts`** → `GenericUtils.test.ts`:
> `testJson` (valid → object, invalid → null), `waitMs` (use `vi.useFakeTimers`),
> `readFile` (jsdom `File`/`Blob` round-trip through the FileReader; both the
> success and error paths), `getRandomInt` bounds over many iterations, plus any
> other pure exports you find (read the file; it's ~70 lines).
>
> **3. `src/app/utils/FcmUtils.ts`** (16 lines) → cover its validation/parsing
> exports exactly.
>
> Rules: no snapshot tests; assert exact values. Verify the full ui suite passes and
> the prod build (`npm run build -w @bluebubbles/ui`) is unaffected.

**Done when:** apiClient routing/auth-header/error contracts and all pure utils are
covered; suite green.

### Task C3 — Redux slices

**Prompt:**

> [Requires C1 merged. Same environment/conventions as C2.]
>
> Test every slice in `packages/ui/src/app/slices/` (`ConfigSlice`, `DevicesSlice`,
> `LogsSlice`, `NotificationsSlice`, `StatsSlice`, `WebhooksSlice`), co-located
> `*.test.ts` next to each.
>
> KEY REPO QUIRK: `ConfigSlice` reducers call `invoke('set-config', ...)` (a network
> side-effect) INSIDE the reducer when `saveToDb !== false`. Mock the transport
> module at the top of the test file:
> `vi.mock('lib/apiClient', () => ({ invoke: vi.fn().mockResolvedValue(undefined) }))`
> — the alias `lib/apiClient` is how the slices import it. Then assert BOTH the state
> transition AND the `invoke` call/no-call: `setConfig` with `saveToDb: true` (and
> default) fires `invoke('set-config', {name: value})`; `saveToDb: false` (server-
> originated) does not; an unchanged value still short-circuits the state write (read
> the reducer for the exact early-return).
>
> For every slice: exercise each reducer through `slice.reducer(prevState, action)`
> with the real action creators — initial state, add/update/remove, and whatever
> dedup/ordering/cap logic the source has (LogsSlice likely caps or appends; read
> each file, ~25–120 lines each, and test the actual behavior including one
> non-obvious edge per reducer). Don't test that Redux Toolkit works — test THIS
> repo's logic (merging, dedup keys, sort order, side-effect gating).
>
> Verify the full ui suite passes.

**Done when:** all six slices have co-located tests including the ConfigSlice
side-effect gating; suite green.

### Task C4 — hooks + leaf components

**Prompt:**

> [Requires C1 merged. Same environment/conventions as C2. Use `renderWithProviders`
> from `src/test/testUtils.tsx` for anything Mantine.]
>
> **Hooks** (`src/app/hooks/`): `UseInterval.ts` and `UseTimeout.ts` with
> `renderHook` + `vi.useFakeTimers`: callback fires on schedule, latest-callback ref
> semantics (change the callback between ticks — the NEW one must fire), `null`
> delay pauses, unmount cleans up (no fire after unmount). Skip
> `UseIsomorphicLayoutEffect` (an alias) and `UseBackground` if it's a trivial
> pass-through — read them first and use judgment.
>
> **Leaf components** — pick these three (small, logic-bearing, no router/socket):
> 1. `src/app/components/ImageFromData.tsx` — renders the right `src` (data-URI
>    handling) for given bytes/mime props; nothing rendered (or fallback) when data
>    is absent.
> 2. `src/app/components/fields/TimeframeDropdownField.tsx` — options render;
>    selecting one calls the change handler with the right value
>    (`@testing-library/user-event`).
> 3. `src/app/components/tables/WebhooksTable.tsx` — given a couple of webhook rows,
>    renders url/events; the delete action invokes its callback with the right id.
>    If it reaches into the store, drive it through `renderWithProviders` with
>    preloaded state instead of prop fakes — read the component first and choose
>    the simpler faithful option.
> Read each component before testing; if one turns out to have a hard dependency on
> the Electron shell or live socket, swap it for another leaf component of similar
> size and say so.
>
> Assert user-visible behavior (roles/text via testing-library queries), not
> implementation details or Mantine class names. No snapshots.
>
> Verify the full ui suite passes.

**Done when:** timer hooks + three leaf components tested through user-visible
behavior; suite green.

---

## Suggested execution order

| Wave | Tasks | Notes |
|---|---|---|
| 1 | A1, A2, A3, A4, B1, C1 | All independent of each other. |
| 2 | C2, C3, C4 | After C1 lands. Independent of each other. |

Final gate after all waves (run by the orchestrator, not the task agents):
`npm test -w @bluebubbles/bbd && npm test -w @bluebubbles/protocol && npm test -w @bluebubbles/ui`
plus `npm run lint -w @bluebubbles/bbd` and both typechecks — everything green, and
`git status` shows only test files, the two `package.json` edits (protocol script, ui
devDeps/scripts), the ui vite-config test block, `src/test/` helpers, and the lockfile.
