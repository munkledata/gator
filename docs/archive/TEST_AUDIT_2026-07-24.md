# Test-quality audit — 2026-07-24

> **Historical snapshot — superseded 2026-08-04.** This document preserves dated test-audit evidence.
> For current priorities and open/closed status, use
> [`REMEDIATION_PLAN_2026-08-03.md`](../../REMEDIATION_PLAN_2026-08-03.md) for current repository-wide status.

> ## ✅ RESOLVED — 2026-07-25
> Every finding below was fixed. Summary of what changed:
> - **Product bug fixed:** `api/execute.ts` now honors a handler-thrown numeric `status`, so
>   scheduled-message create → **400** and unknown-id update → **404** (were masked as 500).
>   The weak `!= 200` negative test now asserts the exact status; added the create-guard 400 test.
> - **Flake fixed:** `watcher.test.ts` converted to deterministic `node:test` mock timers; added
>   `ChatDbWatcher` filename-filter + reconcile coverage (source gained an injectable `watch`).
> - **Dead code deleted:** removed `LaunchAgentManager` and the `TunnelProvider` /
>   `StaticHostnameProvider` / `ManagedTunnelProvider` classes + barrel exports + their tests
>   (kept the live `generateLaunchAgentPlist`, added its XML-escaping test).
> - **All 16 mislabeled/tautological, 10 weak-negative, and 165 missing-negative gaps addressed**
>   (185 findings fixed across 106 files; the 4 handled centrally listed above).
> - **4 real source bugs fixed as a side effect** of writing honest negative tests: `LocalPortField`
>   NaN guard + a `65635`→`65535` max-port typo; `ZrokReservedNameField` regex now enforces the
>   lowercase-only rule its error message always claimed; `chatBackgroundRoutes` ETag now handles
>   per-token weak validators; `DevicesSlice` clear-devices now shows an error toast on failure.
> - **Verified:** bbd **957/957**, ui **512/512** (was 464), protocol **12/12**; bbd typecheck +
>   lint clean; protocol typecheck clean. All CI gates green.
>
> The findings below are retained as the historical record of what was found.

---

Audited **all 181 test files** (108 bbd + 70 ui + 3 protocol) against four questions:

1. Does each test actually test what its name/description claims?
2. Is the feature under test actually finished in the source?
3. Are the negative (error/rejection) tests correct — do they fail for the *right* reason?
4. Are there *enough* negative tests for the real error paths in the source?

**Method:** one agent per test file read the test *and* its real source module, then every
finding went through a second, adversarial agent that tried to *refute* it against the code.
215 raw findings → 22 refuted → **193 survived**. I then hand-verified the highest-impact ones
against the source myself (noted inline). Numbers below are post-verification, with severities
corrected by the verify pass.

## Headline

- **71 of 181 files are clean** (zero surviving findings). The suite is, on the whole, honest and
  well-targeted — most tests do exercise what they claim.
- **1 real product bug** surfaced (not just a test gap): scheduled-message create/update return
  HTTP **500** where they promise **400 / 404**. A weak negative test hides it. See B1.
- **1 flaky test** found by actually running the suite: `watcher.test.ts` "maxWait … no
  starvation" fails under CPU load, passes 5/5 in isolation. Real-timer timing test. See E.
- **Two confirmations of the repo's known "built-but-not-mounted" pattern**: `LaunchAgentManager`
  and the `TunnelProvider` abstraction are green-tested but never instantiated in production.
- The remaining 159 findings are **low-severity missing-negative-test gaps** — minor, spread over
  101 files. Listed in §D.

Baseline pass/fail (run 2026-07-24): **bbd** all green except the one flake above · **ui** 464/464 ·
**protocol** 12/12.

---

## A. Tests that don't test what they claim (mislabeled / tautological) — 16

### Mislabeled (the name promises more than the body checks)

| Test | Problem |
|---|---|
| `bbd/test/webhooks.test.ts:22-39` | "webhook create/**list**/delete operations" never calls the `list-webhooks` operation — it asserts `store.list()` directly, so the list *handler* is untested. |
| `bbd/test/statsReader.test.ts:80-86` | "excludes blank/NULL-named chats" — the fixture never joins a message to the blank/NULL chats (rows 3,4), so the source's `display_name` WHERE filter is never actually exercised. The assertion would pass with the filter removed. |
| `bbd/test/configStore.test.ts:14` | "device CRUD with the provider **discriminator**" only ever uses an `FcmDevice`; no `WebPushDevice`, and the store never branches on provider. The discriminator is never tested. |
| `bbd/test/contacts.test.ts:55` | Named after the `query-contacts` **operation** but calls `svc.queryByAddresses(...)` directly — the operation wrapper is never executed. |
| `bbd/test/rcsSidecar.test.ts:85` | "auto-restarts **with backoff**" injects `restartDelayMs: () => 0`, so it proves a restart happens but never that any backoff/delay logic runs. |
| `bbd/test/attachmentUploadRoutes.test.ts:358` | "401 **without** … a password" — both requests send `?password=wrong`; the no-password branch is never hit. |
| `ui/.../tables/DevicesTable.test.tsx` | "truncated id" uses 16-char ids so nothing is truncated (`substring(0,100)`); it only verifies `...` is always appended. |
| `ui/.../tables/LogsTable.test.tsx:27-34` | "across all styled types" asserts only that message strings render, never the per-type color/weight that `getLogRow` computes — the only thing that varies by type. |
| `ui/.../fields/WebPushField.test.tsx:103-111` | "disable … **and refreshes**" only asserts `disableWebPush` was called; the refresh half is never checked. |
| `ui/.../fields/ServerPasswordField.test.tsx:84-99` | Attributes error-clearing to the save handler, but `onChange` clears the error on the first keystroke, so the save-path clear branch never runs. |
| `ui/src/app/constants.test.ts` | Advertises itself as a guard that fails if a producer-less webhook event "creeps back in", but only checks a hardcoded 6-item allowlist / 5-item blocklist instead of cross-checking the real `webhookEventOptions` against server producers. A new producer-less event would pass green. |

### Tautological (asserts a value against a copy of itself)

| Test | Problem |
|---|---|
| `bbd/test/auth.test.ts:57-70` **(medium)** | "caps the map under a flood (audit F27)" records 500 keys once each (count=1) with `maxFailures=10`, then asserts `isLocked(...) === false`. That's `1 >= 10 === false` for **every** key whether evicted, tracked, or expired — the assertions are invariant, and would pass verbatim if the cap and `#sweep` eviction were deleted. *Hand-verified against `auth.ts:87`.* |
| `bbd/test/fingerprint.test.ts:34-35` | Asserts `topFrame(stack) === normalize("…")`, but `topFrame` internally returns `normalize(line)` — re-checks `normalize`, not `topFrame`'s pinned output. |
| `bbd/test/findmyDecrypt.test.ts:397-402` | Recomputes `expected` with the exact predicate from `macosVersion.ts:18` — validates the function against a re-implementation of itself. (Mitigated by a separate hardcoded-boundary test.) |
| `bbd/test/fcmPayloadCrypto.test.ts:17` | `FCM_ENCRYPTION_TYPE === "AEAD_GCM_V1"` compares the exported constant to the same literal. Benign, but tests nothing. |
| `protocol/test/entities.test.ts` | Runtime `assert()`s re-check the object literals the test defined; the real enforcement is the compile-time type annotation. **Disclosed and acceptable** for a types-only module. |

---

## B. Features that aren't actually finished / are dead in production — 3

### B1. **PRODUCT BUG** — scheduled-message error contract returns 500, not 400/404
*Hand-verified against source.* `scheduledOperations.ts:63` and `:132` do
`throw Object.assign(new Error(...), { status: 400 / 404 })`, but `execute.ts:117-136` only maps
`AdminOnlyError`/`NotFoundError`/`BridgeUnavailableError` — it **never reads a thrown error's
`.status`**. So both fall through to `failure(500)`. The create-validation guard and the
"no such scheduled message" update both return **500** instead of the intended 400/404.
- Masked by weak test `scheduled.test.ts:283-289` which only asserts `notEqual(status, 200)` (see C1).
- The create-guard path (`scheduledOperations.ts:62-64`) has *no* negative test at all (see D).
- **Fix:** throw `NotFoundError` / a validation error the `execute` catch actually maps (or move
  the checks into the zod schema so they 400 the normal way), then assert the exact status.

### B2. `LaunchAgentManager` is tested but never instantiated in production
*Hand-verified: grep finds zero `new LaunchAgentManager` outside its own definition.* Two of the
three `launchd.test.ts` tests exercise `install`/`uninstall` (launchctl `bootstrap`/`bootout`),
but production auto-start uses only `generateLaunchAgentPlist` via `AutoStartService`'s deliberate
**file-only** path (booting a live agent out would kill the running app). The class is exported
(`index.ts`) and green-tested but dead. → wire it into a real caller, remove it, or mark it
intentionally-retained; and point the install/uninstall tests at `AutoStartService`.

### B3. `TunnelProvider` abstraction (`StaticHostnameProvider` / `ManagedTunnelProvider`) not wired
*Hand-verified: only reference outside the definition is the barrel re-export.* `networking.test.ts:12-30`
tests these, and the module comment calls `StaticHostnameProvider` "the recommended default", but
`backend.ts` uses `ZrokTunnel` for tunneling (`backend.ts:751`), which doesn't implement the
interface. Built-but-not-mounted. → select a `TunnelProvider` in `backend.ts`, or make
`ZrokTunnel` implement it, or mark experimental.

> Every other tested module (178/181) was judged finished and wired.

---

## C. Negative tests that are wrong or would pass anyway — 10

| Test | Problem | Sev |
|---|---|---|
| `bbd/test/scheduled.test.ts:283-289` (C1) | "404s an unknown id" asserts only `!= 200`, so it passes on the actual **500** and hides that the promised 404 never happens (see B1). | med |
| `bbd/test/rcsOperations.test.ts:117-122` | "409 → pair first" sets body `{error:"not paired"}` and asserts `/pair/i`. The *raw* sidecar body also matches `/pair/i`, so the test passes even if the `409 → RcsNotPairedError` mapping were removed. Assert the distinctive mapped copy and use a body without "pair". | med |
| `bbd/test/firebaseSetup.test.ts:47,116` | Two `assert.rejects` with **no error matcher** — any unrelated throw passes. Add `/HTTP 400/`, `/state mismatch/`. | low |
| `bbd/test/networking.test.ts:45-58` | "refuses an SSRF target" injects a toy `startsWith("https")` guard instead of the real `isPublicHttpUrl`, so `http://169.254.169.254` is rejected for the *scheme*, not for being link-local. A `https://169.254.169.254` would pass. | low |
| `bbd/test/transport.test.ts:85` | "wrong secret rejected" asserts only `isConnected() === false`, which is true for *any* unauthenticated state — doesn't prove the client was actually dropped. Also assert the socket closed. | low |
| `bbd/test/webpush.test.ts:151-152` | 410 test matches the message but not `PushHttpError.status`, the field dead-subscription pruning depends on. Assert `err instanceof PushHttpError && err.status === 410`. | low |
| `ui/.../PrivateApiStatus.test.tsx:42-49` | "keeps last-known status when fetch rejects" rejects the *first* fetch, so status is still the initial `null` → `...`. Never establishes a last-known value; passes even if `.catch()` were removed. | low |
| `ui/.../fields/WebPushField.test.tsx:56-61` | "falls back to not-configured on load failure" asserts a state identical to the default initial render — doesn't verify the `.catch()`. | low |
| `ui/.../fields/CloudflareDdnsField.test.tsx` | Success/failure sync tests assert the component's *hardcoded fallback* string, so they don't prove the message is threaded from the response. Use a distinctive `message`. | low |
| `ui/.../stats/index.test.tsx:52-57` | "null value shows the loading placeholder" never asserts the `<Skeleton>`; its only real check (`queryByText("0")` absent) passes regardless. | low |

---

## D. Missing negative tests (real error paths with no coverage) — 165

### Medium — concrete, worth adding
- `bbd/test/helperInjector.test.ts` — the consecutive-failure backoff + give-up path
  (`MAX_FAILURES=5`, `HelperInjector.ts:218-253`) is never exercised; the mock's `spawnInjected`
  can't reject.
- `bbd/test/networking.test.ts` — `WebhookDispatcher`'s `return false` after exhausting retries and
  its fetch-throws `catch` (`webhook.ts:104-115`) are untested; the only retry test succeeds on the 3rd try.
- `bbd/test/scheduled.test.ts` — `normalizeCreate`'s 400 guard (missing chatGuid / neither text nor
  attachment) has no test (and currently returns 500 — see B1).
- `ui/.../fields/LocalPortField.test.tsx` — clearing the field to empty → `Number.parseInt("")` =
  `NaN`, which slips past every guard and dispatches `setConfig({socket_port: NaN})`. No test; source
  also lacks a NaN guard.
- `ui/.../layouts/rcs/RcsLayout.test.tsx` — **(×2)** the pairing-failure path (rejection toast +
  `pair.state === 'failed'` retry form) and the entire paired-but-disconnected "session expired /
  re-authenticate" branch are never rendered or asserted.

### Low — 159 gaps across 101 files
Minor single-branch gaps (a defensive `throw`, an empty-input case, one un-hit `catch`). Highest
counts: `acme.test.ts` (5), `errorReportStore.test.ts` (4), `firebaseSetup.test.ts` (4),
`attributedBody`/`facetimeFindmy`/`notifications`/`rcsMapping`/`zrok`/`ScheduledMessagesLayout` (3
each). Full per-file counts captured in the audit run; treat as a backlog, not a blocker.

---

## E. Flaky test (found by running the suite, not by static read)
`bbd/test/watcher.test.ts:37` "maxWait fires within the ceiling … (no starvation)" **failed** in the
full-suite run and passed **5/5 in isolation**. It uses real wall-clock timers (debounce 30 ms,
ceiling 50 ms) inside a 70 ms window; under concurrent CPU load the timers starve and the ceiling
fire slips past the window. This matches the documented UI-flakiness-under-load issue
(`OPEN_ITEMS_PLAN.md` §1.2) but on the bbd side. **Fix:** use fake/injected timers (the `Debouncer`
already takes an injectable clock elsewhere) or widen the window well past the ceiling.

---

## Suggested priority
1. **B1** — fix the scheduled 500→400/404 status bug and tighten C1 to assert the exact status.
2. **E** — de-flake `watcher.test.ts` (it will bite parallel CI).
3. **A/auth F27** and **C/rcsOperations, webpush, transport** — make the assertions actually depend
   on the behavior they name.
4. **B2/B3** — decide: wire the dead abstractions in, or delete + retarget their tests.
5. **D medium** — add the six concrete negative tests.
6. **A mislabeled + C low + D low** — steady backlog.
</content>
</invoke>
