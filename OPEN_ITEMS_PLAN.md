# Open Items Plan

> **Historical snapshot — superseded 2026-08-04.** This document preserves dated planning evidence.
> For current priorities and open/closed status, use
> [`REMEDIATION_PLAN_2026-08-03.md`](REMEDIATION_PLAN_2026-08-03.md) for current repository-wide status.

> **STATUS: Phase 1 COMPLETE (2026-07-17) — 1.1 and 1.2 both shipped and verified. Also done the
> same day (pulled forward from the backlog / added by owner request): first-class VCF
> contact-card send (`send-contact` + `supports_send_contact`, bbd 688 → 702 tests, protocol
> 8 → 11), and an automatic patch-version bump on every DMG build (`scripts/bump-version.mjs`,
> wired into root `build`, `release`, and `build-x64.sh`; keeps root + server + ui `package.json`
> in lockstep, covered by `npm test` at the repo root). Gator **2.0.1 built and deployed to the prod
> MacBook** (verified: version + `send-contact` marker flipped, daemon on 1235, local + public
> ping green). Phases 2–5 remained open at that checkpoint.** This plan collected the items open after
> the full documentation audit of 2026-07-17, which verified that all items marked complete in
> `SCHEMA_GAPS_PLAN.md`, `TEST_COVERAGE_PLAN.md`, `UI_COVERAGE_PLAN.md`, and `analysis.md` /
> `AUDIT_FOLLOWUPS.md` were reported complete with no false completion claims at that checkpoint.
> That result is dated evidence, not a current all-clear. What follows is the historical remainder,
> ordered by what can be done here and now first. Tasks are written to be executable
> independently; each has done-criteria.

Environment legend:
- **[dev]** — doable on this dev machine right now.
- **[prod-mac]** — needs the packaged build on the production MacBook (`bubbless-macbook-pro`,
  deploy routine: clean build + Taildrop; see memory/deploy notes).
- **[trusted-registry]** — needs a machine with direct (unproxied) `registry.npmjs.org` access.

---

## Phase 1 — small code fixes [dev] — ✅ DONE 2026-07-17

### 1.1 S14 residual: `will-navigate` fallback has no scheme allowlist ✅
The last unfinished piece of audit finding S14. In `packages/server/src/main.ts` (~line 258),
the `will-navigate` handler calls `shell.openExternal(url)` on any off-origin URL with **no
scheme check**, while the sibling paths (`setWindowOpenHandler`, the `open-external` IPC) both
allowlist `^https?://`. A crafted in-window navigation could hand a `file://` or custom-scheme
URL to the OS.

**Fix:** apply the same `^https?://` allowlist in the `will-navigate` handler; drop the URL
silently (or log) when it fails the check.
**Done when:** all three open-external paths share the identical scheme check; manual test —
a navigation to a non-http(s) URL is blocked; `npm run typecheck -w` passes for the server
package.
**Effort:** ~15 minutes.

### 1.2 UI test suite flakiness under load (found during the 2026-07-17 audit) ✅
_Resolved via timeouts only (no spec edits needed): `testTimeout`/`hookTimeout`/`teardownTimeout`
20s in `vite.config.ts` + Testing Library `asyncUtilTimeout` 5s in `src/test/setup.ts`. Verified
454/454 twice while the bbd suite ran concurrently (loadavg 33)._
`npm test -w @bluebubbles/ui` is 454/454 green **only on an idle machine**. Run concurrently
with another suite, 15–53 async-heavy specs fail on timeouts (e.g. `ScheduledMessagesLayout`
"Delete All confirms then calls the bulk-delete seam"); every one passes when re-run in
isolation. "All green" is therefore not robust — this will bite any CI that parallelizes.

**Fix (boring, two layers):**
1. In `packages/ui/vite.config.ts` test config, cap parallelism (e.g. `maxWorkers`) and/or
   raise `testTimeout` from the default 5s to 15–20s — timeouts should mean "hung", not "slow
   machine".
2. Reproduce under load (run the bbd suite simultaneously), collect the failing spec list, and
   convert brittle waits in those specs to `findBy*` / `waitFor` with adequate timeouts.

**Done when:** UI suite passes while `npm test -w @bluebubbles/bbd` runs concurrently, twice
in a row.
**Effort:** half a day.

---

## Phase 2 — on-device validation pass [prod-mac]

Four audit follow-ups are wired in code but were never exercised on a packaged build, plus two
schema-gap questions need empirical observation. One deploy session covers all six. Deploy the
current master build first.

### 2.1 F1 — live fanout hydration
Send/receive messages on the real `chat.db`; confirm socket/webhook events carry hydrated
DTOs with top-level `chatGuid` (`serialize/messageFanout.ts`).
**Done when:** a received message produces a fully-hydrated `new-message` event over socket
and webhook.

### 2.2 F17 — tunnel listener is API-only
With zrok up, request the SPA root and `/oauth/callback` through the tunnel URL.
**Done when:** both are refused (404/403) via tunnel while still served locally.

### 2.3 F19 — crash resilience
Simulate failure (lock/rename `chat.db` briefly, kill the helper) while the daemon runs.
**Done when:** daemon logs the error, keeps serving, and recovers without a restart.

### 2.4 F18 — launchd Keychain ACL prompt
Start via the packaged/launchd path and read a Keychain-vaulted secret.
**Done when:** no blocking ACL prompt (or the 5s spawn timeout in `SecretStore.ts` degrades
gracefully and the behavior is documented in `AUDIT_FOLLOWUPS.md`).

### 2.5 P2 — Apple Send Later at-send transition (schema gaps)
Schedule a message from the iPhone to arrive while watching the Mac. Observe the
`schedule_type`/`schedule_state`/`date` transition in `chat.db` at send time, and confirm the
server emits the message exactly once (suppressed while pending, emitted at send).
**Done when:** the observed transition is recorded in `SCHEMA_GAPS_PLAN.md` and the
"empirically unconfirmed" caveats in `appleConstants.ts:167-189` are updated.

### 2.6 P5 — `group_action_type` 3 and 5 semantics (opportunistic)
If group-chat events can be triggered (leave, icon/background changes), capture rows and see
whether gat 3/5 appear. Low priority; keep unnamed if still unobserved.

**Effort (whole phase):** one deploy + a couple of hours of hands-on testing.

---

## Phase 3 — production watchdog health check [prod-mac, ops] — ✅ DONE 2026-07-23

_Shipped and live-verified: `~/bin/gator-watchdog.sh` on prod now pings
`localhost:1235/api/v1/ping` (unauthenticated, `--max-time 5`) and restarts Gator after 3
consecutive failures (~90 s at the 30 s interval), with TERM→KILL escalation and cleanup of any
orphaned listener still holding the port. Verified end-to-end by SIGSTOP-ing the live daemon:
3 logged failures → restart → healthy local + public ping, no flapping. Versioned copy at
`docs/ops/gator-watchdog.sh`; behavior + test procedure documented in `docs/PROD_OPS.md` §1._

`docs/PROD_OPS.md` notes the watchdog only restarts a **dead** process, not a **hung** one.
Upgrade `~/bin/gator-watchdog.sh` on the prod host: curl `/api/v1/ping` (localhost, with the
configured password, short `--max-time`), and restart the daemon after N consecutive failures
(N=3 to avoid flapping on momentary stalls).
**Done when:** manually SIGSTOP-ing the daemon gets it restarted by the watchdog within
N × interval; `docs/PROD_OPS.md` updated to describe the new behavior.
**Effort:** ~1 hour.

---

## Phase 4 — lockfile regeneration (S10/S16) [trusted-registry]

Historical state (measured 2026-07-17): 119 of 1,105 external deps carried `integrity`; ~986 did
not. This plan incorrectly described `lodash@4.18.1` as nonexistent; it is a real npm release.
The actual unresolved concern was missing lockfile provenance metadata. On a machine with direct
npmjs.org access:

```bash
rm -rf node_modules package-lock.json
npm install
npm run rebuild            # natives (ignore-scripts is on)
npm test -w @bluebubbles/bbd && npm test -w @bluebubbles/protocol && npm test -w @bluebubbles/ui
# commit the regenerated lockfile
```

**Done when:** every external dep in `package-lock.json` has `integrity` + `resolved`, registry
provenance is verified, all three suites pass, CI (`npm ci`) is green.
**Effort:** ~1 hour on the right machine. Blocked until one is available.

## Phase 5 — EOL toolchain bump (S18) [trusted-registry]

eslint 8 → 9 (flat config — the real work), prettier 2 → 3, babel-loader 8 / webpack-cli 4 →
current, across `ui`/`server`/`bbd`. Split per package, one PR each, `lint`+`typecheck`+tests
green after each. Do **after** Phase 4 so new versions land in a trustworthy lockfile.
**Effort:** 1–2 days. Deliberately last: pure maintenance, no user-facing value.

---

## Backlog — intentionally deferred (do not schedule; recorded so they aren't forgotten)

- ~~**VCF contact-card send** as a first-class action~~ — **DONE 2026-07-17** (`send-contact`,
  POST `/api/v1/message/contact`; server-side vCard 3.0; `supports_send_contact` capability).
- **Attachment blurhash + live-photo pairing** — deferred as fragile, low headline value.
- **Deletion tombstones v2** (`deleted_messages`/`sync_deleted_messages` hard deletes) and
  **recovery re-emit** — documented out of scope for deletion-detection v1.
- **Fully-headless build** (daemon as LaunchAgent, drop Electron) — long-term direction;
  groundwork (`HeadlessHostPlatform`) already exists.
- **Owner-excluded:** Google Contacts, iCloud alias management, stock-client wire compat
  (`/fcm/*`, legacy socket events), auto-update, managed ngrok/cloudflared, UnifiedPush.
