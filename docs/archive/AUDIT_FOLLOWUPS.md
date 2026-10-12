# Audit follow-ups (2026-06-21 security/functional audit)

> **Historical snapshot — superseded 2026-08-04.** This document preserves dated audit evidence.
> For current priorities and open/closed status, use
> [`REMEDIATION_PLAN_2026-08-03.md`](../../REMEDIATION_PLAN_2026-08-03.md) for current repository-wide status.

The full cross-repo audit lives in the app repo at
`bluebubbles-rn/SECURITY_FUNCTIONAL_AUDIT_2026-06-21.md`. At that merge checkpoint, the server
findings in that audit were reported fixed (verification: `tsc --noEmit` clean, 249 tests pass).
That statement is scoped to the 2026-06-21 audit, not a current security all-clear. These were the
items deliberately left open then.

## DONE — Push-delivery hardening (2026-07-17, cross-repo adversarial review)

Fixes for the FCM delivery path found by a six-lens adversarial review of the push pipeline
(the app-side counterparts landed in `bluebubbles-rn`). Verified: `tsc --noEmit` clean, 713 bbd
tests pass.
- **Silent syncs no longer burn the FCM high-priority quota (S1).** `pushMessageSink` (`backend.ts`)
  now sends only `new-message` at `priority: "high"`; `updated-message` (delivered/read/edit) and
  `message-deleted` — which the client shows NO notification for — go at `"normal"`. Sending those
  silent data-only syncs at high priority exhausts the app's per-Doze-bucket high-priority wake
  budget, after which Android downgrades the REAL message pushes to normal and defers them.
- **Transient FCM failures are retried (S3).** `FcmProvider` retries 408/429/5xx and network throws
  with jittered exponential backoff, honoring `Retry-After`; 400/401/403 and 404/410 (dead-target
  prune) are not retried. Previously one blip permanently dropped the push — and for a backgrounded
  app FCM is the only delivery path. `sleep`/`maxRetries` are injected (tests run instantly).
- **4 KB payload cap (S4).** `serialize/pushPayloadCap.ts` trims an over-long `new-message` body
  (preserving guids/chats so the app re-fetches on open) so the assembled data — inflated ~33 % by
  the AEAD base64 frame under `encryptComs` — stays under FCM's 4096-byte hard cap instead of a
  silent HTTP 400 drop. The Web Push path already had a cap; FCM did not.
- **OAuth token: in-flight mint dedup + boot pre-warm.** `FcmProvider.#accessToken` shares one
  in-flight mint across concurrent sends (a cold-cache fanout no longer stampedes Google's token
  endpoint), and `NotificationRegistry.warmUp()` (called at boot) pre-mints off the send hot path.
- **Pickup latency backstops.** `ChatDbWatcher` reconcile shortened 60 s → 5 s (poll is a cheap
  incremental ROWID delta), and the debounce gained a 1 s max-wait ceiling so a continuous
  WAL-commit stream can't defer pickup indefinitely.

## DONE — F18: cloud credentials moved to the macOS Keychain (2026-06-22)

The 5 long-lived **cloud** credentials (FCM service-account, OAuth client secret, VAPID private
key, Cloudflare DDNS token, zrok token) are now stored in the macOS login Keychain, not the
plaintext `config.db`:
- `data/config-db/SecretStore.ts` — `MacKeychainSecretStore` via the `security(1)` CLI (secret on
  STDIN, never argv; 5s spawn timeout so a locked keychain degrades instead of hanging boot;
  `available()` proves real read access with a sentinel round-trip).
- `data/config-db/VaultedConfigStore.ts` — decorator that migrates existing plaintext → Keychain
  (verify-before-redact, so a keychain failure can never lose a credential), redacts them from disk,
  VACUUMs to purge old plaintext bytes, re-hydrates in memory so consumers are unchanged, serializes
  writes (mutex), and tombstones cleared secrets so they can't be resurrected. Degrades to the
  plaintext `DrizzleConfigStore` on a host with no usable keychain.
- The server `password` intentionally STAYS in `config.db` (with `chmod 0600`) — it's a bearer
  secret the app also holds, out of scope for "cloud credentials".
- Verified: 265 tests (incl. a real-Keychain round-trip), an adversarial review, and an end-to-end
  proof against a copy of the live `config.db` (zero secret bytes left in the file).

Remaining at that audit checkpoint for F18:
- **On-device validation (packaged build):** confirm that a codesigned/notarized app launched by
  launchd (no interactive login) does NOT get an interactive Keychain ACL prompt on the first
  `security` access, and that the daemon boots cleanly. The 5s timeout guarantees no hang
  (degrades to a loud "credentials unavailable" warning), but the prompt behavior itself can only be
  verified on a real packaged build. If it prompts, set an explicit non-prompting ACL on write.
- **DONE (2026-06-30): exclude the userData dir from Time Machine / iCloud backups.**
  `host-platform/backupExclusion.ts` runs `tmutil addexclusion <userDataPath>` at boot (best-effort,
  macOS-only, non-blocking), so config.db (0600 but not encrypted at rest — the server `password` +
  non-vaulted residual) isn't copied into backup media where the owner-only permission no longer
  applies. Wired in `backend.ts` right after `userDataPath` is resolved.

## Also fixed (2026-06-22): LAN-URL interface selection

`networking/lanAddress.ts` `getLanIpv4()` returned the first non-internal IPv4, which on a host with
a virtual interface (e.g. `feth*` from a VM/virtualization tool) reported an unreachable address
(observed: `10.144.47.51` instead of the real Wi-Fi `192.168.1.205`). It now skips virtual/tunnel/VM
interfaces (`feth`/`bridge`/`utun`/`awdl`/…) and prefers the physical private-LAN interface.

## Needed live-host validation at that checkpoint (fixed in code; static review could not confirm)

- **F1 — live fanout hydration.** `wireMessageFanout` now hydrates `chats[]`/`handle` (by ROWID /
  handle_id) and attaches a top-level `chatGuid`. Confirm against a real `chat.db` that the live
  socket + FCM DTO actually carry the chat association and the app places the message + notifies.
- **F17 — tunnel API-only listener.** zrok now targets a dedicated `withUi:false` loopback listener;
  `mountFirebaseSetupRoutes` (the `/oauth/callback`) and the static admin SPA are gated on `withUi`.
  Confirm behind a real zrok binary that the admin SPA and the OAuth callback are NOT reachable
  through the public tunnel, and that the API + sockets still work over it.
- **F19 — crash resilience.** Added a non-exiting `unhandledRejection`/`uncaughtException` logger and
  `.catch` on the fire-and-forget ingestion sinks (poll / webhook / notify), plus degrade-to-empty on
  transient DB reads. Confirm a transient `chat.db` `SQLITE_BUSY`/`IOERR` no longer crashes the daemon.
- **DONE (2026-06-30): server-side helper-event validation.** Helper frames (typing / read-status /
  group / facetime) are now envelope-validated with zod (`private-api/eventValidation.ts` —
  `parseHelperEvent`) before being relayed to authed sockets + webhooks: a non-object `data` or empty
  event name is dropped, not forwarded (`backend.ts` `forwardHelperEvent`). This validates STRUCTURE
  only; per-event field schemas are intentionally deferred until the dylib's exact payload contract is
  pinned (an over-strict schema would drop valid events). The app's own zod schemas remain the deep
  per-field enforcement point.

## Note

- **F26 — logger redaction.** A light recursive redactor was added to `packages/bbd/src/core/logger.ts`
  for known secret-ish keys; sanity-check it doesn't add measurable overhead on hot log paths.
