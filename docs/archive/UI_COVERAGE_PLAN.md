# UI Coverage Plan — target: ≥70% line coverage in `packages/ui`

> **Historical snapshot — superseded 2026-08-04.** This document preserves dated UI-coverage evidence.
> For current priorities and open/closed status, use
> [`REMEDIATION_PLAN_2026-08-03.md`](../../REMEDIATION_PLAN_2026-08-03.md) for current repository-wide status.

> **STATUS: COMPLETED.** The ≥70% target was met (~85% lines reached across the waves) and the
> floor is now **enforced** — `packages/ui/vite.config.ts` has `thresholds: { lines: 70,
> statements: 70 }` active. At the plan's completion checkpoint, the UI suite had **69 test files /
> 454 tests**, all green. The
> baseline and per-wave plan below are kept as the record of the work. (Minor plan-author drift,
> now moot: there is no `ContactDialog` component, `src/app/actions/` has 6 files, not 7, and
> `app/components/fields` has 24 files, not 27 — all covered.)

Follow-up to `TEST_COVERAGE_PLAN.md` (executed 2026-07-13). Written so each task can be
handed to an independent agent (Opus 4.8) as a self-contained prompt.

## Historical baseline (measured 2026-07-14)

Coverage tooling is already wired up (`@vitest/coverage-v8` installed; honest
include/exclude configured in `packages/ui/vite.config.ts`; `src/index.tsx` bootstrap and
test helpers excluded). Measure with:

```
npm run test:coverage -w @bluebubbles/ui        # text summary
# per-file details: packages/ui/coverage/coverage-summary.json (or coverage/index.html)
```

**Baseline: 14.19% lines (266 / 1,874).** Target 70% = ~1,312 covered lines → **~1,046
lines to go.** The tests that exist (100, all passing) cover slices, utils, apiClient's
HTTP half, timer hooks, and 4 leaf components.

### Where the uncovered lines live (v8 line counts, biggest first)

| Directory | Uncovered | Files | Notes |
|---|---|---|---|
| `app/components/fields` | 475 | 27 | Settings field widgets — highly repetitive, one shared pattern |
| `app/components/modals` | 272 | 6 | Dialogs (webhook, scheduled msg, contact, DDNS, zrok, confirm) |
| `app/layouts/contacts` | 139 | 1 | Biggest single file (`ContactsLayout.tsx`) |
| `app/components` (root) | 106 | 7 | FilePicker, PermissionRequirements, PrivateApiStatus, … |
| `app/actions` | 86 | 7 | Thin `invoke()` wrappers — cheapest lines in the repo |
| `app/layouts/rcs` | 85 | 1 | |
| `app/layouts/scheduledMessages` | 67 | 1 | |
| `app/components/stats` | 62 | 8 | Stat boxes (fetch → format → display) |
| `app/components/tables` | 60 | 6 | Contacts/Devices/Logs/Notifications/Scheduled tables |
| `app/utils` | 53 | 5 | Remaining: `ToastUtils`, `IpcUtils` |
| `app/layouts/logs` + `devices` | 65 | 2 | |
| `lib` | 16 | 1 | apiClient's Socket.IO half |
| everything else (small layouts, walkthrough, containers) | ~150 | ~20 | Mostly static JSX — low priority |

Covering the first ten rows (~1,386 uncovered lines) at even ~75% depth clears the 70%
bar with margin. The walkthrough/static layouts are NOT needed.

---

## Shared context — paste into EVERY agent prompt

> You are in `/Users/munkle/github/BB/bluebubbles-server`, an npm-workspaces monorepo.
> UI tests: Vitest 4 + jsdom + Testing Library in `packages/ui`, co-located
> `<name>.test.ts(x)` next to the source. `globals: false` — import `{ describe, test,
> expect, vi, afterEach }` from `"vitest"` explicitly, and every component test file
> needs `afterEach(cleanup)` (no automatic cleanup). Helpers: `renderWithProviders(ui,
> { preloadedState })` from `src/test/testUtils.tsx` (MantineProvider + fresh Redux
> store) plus re-exported testing-library helpers and `userEvent`.
>
> Mocking rules (hard-won, follow exactly):
> - Anything importing `lib/apiClient` fires real network/socket code —
>   `vi.mock('lib/apiClient', () => ({ invoke: vi.fn().mockResolvedValue(undefined), onEvent: vi.fn(), offEvent: vi.fn(), apiClient: {} }))`
>   at the top of the file, matching the EXACT import specifier the source uses
>   (check it — some files import `../../utils/IpcUtils` instead; mock that then).
> - Toasts: mock `app/utils/ToastUtils` (or the relative specifier used) when a
>   component calls `showSuccessToast`/`showErrorToast`.
> - Mantine renders Selects/Modals into a portal — query `screen` (document-level),
>   not the container. `NativeSelect` is a real `<select>`; use
>   `userEvent.selectOptions`.
> - Assert user-visible behavior (roles, accessible names, text) — never Mantine
>   class names. No snapshot tests.
>
> Do NOT run git commit. Do NOT add dependencies. Do NOT modify source files — if a
> test reveals a real bug, document it with a skipped test + explanatory comment and
> REPORT it in your final message (this protocol found 6 real bugs last round).
>
> Depth guideline: you are chasing LINE coverage honestly — render each component in
> its main states and drive its interactions (change, submit, toggle, error path).
> Don't write assertion-free "it renders" tests, but also don't gold-plate: one test
> per behavior, not per line.
>
> Verify before declaring done:
> 1. `npm test -w @bluebubbles/ui` — everything passes.
> 2. `npm run test:coverage -w @bluebubbles/ui` — report the NEW total line % and the
>    per-file % for each file you touched (from `coverage/coverage-summary.json`).
> 3. `npm run build -w @bluebubbles/ui` — prod build unaffected.

---

## Wave 1 — five independent tasks (parallel)

### D1 — actions + remaining utils + apiClient socket half (~155 lines)

> [Shared context.] Cover:
> 1. Every file in `src/app/actions/` (7 files, co-located tests). They are thin
>    wrappers over `invoke(channel, payload)` — mock `lib/apiClient` and assert each
>    exported function calls the right channel with the right payload shape and
>    returns/unwraps what the source returns. `ConfigActions.importFindMyKeys` has
>    real branching (canceled folder pick) — cover both branches. Read each file;
>    some post-process responses.
> 2. `src/app/utils/ToastUtils.ts` — mock `@mantine/notifications` (`notifications.show`)
>    and assert id prefixes, colors/variants per toast kind, and that `getRandomInt`
>    suffixes make ids unique.
> 3. `src/app/utils/IpcUtils.ts` — mock `lib/apiClient`; it's ~30 exported one-liners
>    plus a few with logic; table-drive the one-liners (loop over
>    [fnName, channel, sampleArgs] tuples) and test the logic-bearing ones individually.
> 4. `src/lib/apiClient.ts` socket half: `vi.mock('socket.io-client')` with a fake
>    `io()` returning a recording socket ({ on, off, emit, connected:true }); cover
>    `onEvent`/`offEvent` subscription forwarding and that the handshake carries
>    `auth.localAuth` when `window.bbShell.localAuth` is set. Extend the EXISTING
>    `src/lib/apiClient.test.ts` — don't create a second file for the same module.

### D2 — settings fields, batch A (14 files, ~240 lines)

> [Shared context.] Cover the first 14 files (alphabetical) in
> `src/app/components/fields/`. Read 3–4 first: they share one shape — read a config
> value from the store, render a Mantine input (Checkbox/TextInput/Select), dispatch
> `setConfig` (and/or an IpcUtils call) on change, sometimes a confirm step or toast.
> Build ONE local test helper (e.g. `renderField(<Field/>, preloadedConfig)`) and
> table-drive the repetitive cases; give fields with real logic (multi-step save,
> validation, conditional rendering like Zrok/Cloudflare token flows) their own
> focused tests covering each branch. Mock `lib/apiClient` (and ToastUtils where
> used) per the shared rules. One test file per component (house convention).

### D3 — settings fields, batch B (remaining 13 files, ~235 lines)

> [Shared context.] Same brief as batch A but for the LAST 13 files (alphabetical) in
> `src/app/components/fields/`. Coordinate nothing — the batches are disjoint files.

### D4 — modals (6 files, ~272 lines)

> [Shared context.] Cover every dialog in `src/app/components/modals/`:
> ConfirmationDialog (confirm/cancel callbacks, `onClose` gating), AddWebhookDialog
> (URL validation, event multi-select, create vs edit-by-`existingId` prefill, submit
> dispatch), ScheduledMessageDialog (field validation, date handling, submit payload),
> ContactDialog (prefill from `existingContact`, avatar section, save/delete paths),
> DynamicDnsDialog and ZrokSetupDialog (input validation + save flow). Render each
> with `isOpen`/opened true via `renderWithProviders`; Mantine modals portal to
> `document.body` — query `screen`. Drive with `userEvent.type/click/selectOptions`.
> Mock `lib/apiClient`, relevant slices' util imports, and ToastUtils per shared rules.

### D5 — stats boxes + remaining tables (14 files, ~122 lines)

> [Shared context.] Cover:
> 1. `src/app/components/stats/` — read `index.tsx`/`types.ts` first; each stat box
>    fetches via an IpcUtils/apiClient call and formats a number/name. Mock the data
>    seam, assert the rendered value (including the formatted >1000 "1.5k" path via
>    NumberUtils) and the loading/empty state. Table-drive the six near-identical
>    boxes if they share a base component.
> 2. The five untested tables in `src/app/components/tables/` (Contacts, Devices,
>    Logs, Notifications, ScheduledMessages — WebhooksTable is done; use its test as
>    the reference): render with 2–3 rows of preloaded state or props (read each to
>    see which), assert row content renders, and drive each row action (delete,
>    read/unread, etc.) asserting the dispatched effect on the store or the mocked
>    IPC call.

## Wave 2 — after wave 1 lands (parallel)

### D6 — root leaf components (7 files, ~106 lines)

> [Shared context.] Cover the remaining files in `src/app/components/` root:
> FilePicker, DropZone is done, AttachmentCacheBox, PermissionRequirements,
> PrivateApiRequirements, PrivateApiStatus. Read each first; they mix store reads
> (preloadedState), IpcUtils calls (mock), and conditional rendering on
> permission/status props — cover each visual state (granted/denied, on/off,
> loading) and each user action.

### D7 — the five big layouts (~356 lines)

> [Shared context.] Cover `ContactsLayout`, `RcsLayout`, `ScheduledMessagesLayout`,
> `LogsLayout`, `DevicesLayout` in `src/app/layouts/`. These compose tables +
> actions + local state. They render inside react-router — if a layout uses router
> hooks, wrap in `<MemoryRouter>` (or extend renderWithProviders with a `route`
> option — add it to testUtils if needed; that file is test infrastructure, not
> product source, so you may edit it). Mock `lib/apiClient` / IpcUtils / actions
> modules per shared rules; preload store state for list data. Cover: initial render
> with data, the empty state, and the 1–2 main interactions each layout owns
> (refresh, add, delete, filter/toggle). Do NOT test the walkthrough/settings static
> layouts — they're excluded from the target on purpose.

## Final gate (orchestrator, not agents)

1. `npm test -w @bluebubbles/ui` and `npm run test:coverage -w @bluebubbles/ui`.
2. If total lines ≥ 70%: flip on enforcement in `packages/ui/vite.config.ts` —
   uncomment the `thresholds: { lines: 70, statements: 70 }` block — and re-run to
   prove the suite passes WITH thresholds.
3. If short: open `coverage/index.html`, sort by uncovered lines, and dispatch one
   top-up task listing the specific files (usually a missed branch in the fields or
   a layout state).
4. `npm run build -w @bluebubbles/ui` + full bbd/protocol suites still green;
   `git status` shows only test files (plus testUtils if D7 extended it).

## Expected math

Wave 1 ≈ 1,024 candidate lines, wave 2 ≈ 462. Historical depth on this codebase is
~75–85% of a file's lines per test pass, so wave 1 alone should land ~55–60% total and
wave 2 pushes past 70% with margin. If an agent reports a file as untestable (hard
Electron/socket dependency), it must say so — those lines then need a `coverage.exclude`
entry with a comment, agreed at the final gate, never a silent miss.
