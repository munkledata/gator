# Live Security Validation — 2026-09-10

This report records privacy-safe evidence from the current Mac and Samsung validation session. It
contains no bearer, password, push token, contact, chat, participant, or message content.

## Artifacts exercised

- macOS package: `/Applications/Gator.app`
- server source commit: `8efc5963377da59b940696f61d663c57d4ea1ded`
- server provenance: clean source, arm64, Node 24.19.0, Electron 42.10.1
- Android package: `com.bluegreengatorapps.messages`
- Android candidate: `0.1.45`, version code 62, source commit `8179d0a`
- Android device: Samsung API 36, connected locally over USB for observation only

The server package is ad-hoc signed. It is suitable for local behavior testing but does not replace
the Developer-ID-signed evidence required by SEC-13, REL-02, and RELEASE-05.

## SEC-04 — closed

### Active scoped credential

A fresh per-device credential paired the clean Android candidate without reusing the shared password.
The server granted the normal app scopes only. The following live HTTP matrix passed 11/11:

| Probe | Result |
|---|---|
| Read server information | 200 |
| List device credentials | 403 `insufficient_scope` |
| Issue a device credential | 403 `insufficient_scope` |
| List webhooks | 403 `insufficient_scope` |
| Create a webhook | 403 `insufficient_scope` |
| Delete a webhook | 403 `insufficient_scope` |
| Read configuration | 403 `insufficient_scope` |
| Read configuration snapshot | 403 `insufficient_scope` |
| Mutate configuration | 403 `insufficient_scope` |
| List other devices | 403 `insufficient_scope` |
| Delete another device | 403 `device_self_only` |

The scoped Socket.IO connection authenticated with `auth.token` and acknowledged `server-info` with
200. The bearer was not placed in a URL, query string, event body, or process argument.
Existing real-host integration coverage also pins a scoped registration to the credential's own
durable device ID, preventing it from registering a second arbitrary device.

### Attachment transport

The live client queried chats/messages until it found an existing attachment. Attachment metadata
returned 200 and a one-byte range download returned 206. Both responses sent
`Referrer-Policy: no-referrer`; neither URL contained a credential or password/token/GUID query
parameter.

### Revocation

Immediately before revocation, the scoped HTTP request and Socket.IO acknowledgement returned 200 and
the bound FCM registration existed. The local administrator then revoked that exact credential.

Verified results:

- its durable credential row is revoked;
- the existing authenticated socket received a server disconnect;
- the old bearer now receives HTTP 401;
- a fresh socket using the revoked bearer receives `unauthorized` and a server disconnect;
- the rejected socket receives no protected operation acknowledgement;
- the bound row is absent from the live `devices` table;
- the refreshed dashboard reports no registered Android devices;
- a post-revocation test notification returned `configured=true`, `total=0`, `sent=0`, `failed=0`;
- Android notification records did not change after that zero-recipient send; and
- the revoked bearer was removed from test memory and was not retained in the clipboard.

Socket.IO presently emits a short-lived client `connect` before its asynchronous authorization callback
finishes. The rejected socket is not placed in a room, receives no operation listeners, and is closed.
This is not an authorization bypass, but moving authentication to Socket.IO middleware and treating
terminal authentication failure as reauthorization-required in the app would remove misleading
reconnect churn without silently deleting its encrypted offline cache.

## SEC-16 — closed

Live protocol/edge checks against the packaged server produced:

| Check | Result |
|---|---|
| Engine.IO 4, native handshake without Origin | 200 |
| Legacy Engine.IO 3 handshake | 400 |
| Cross-site Origin | 403 |
| Same-origin localhost | 200 |
| Duplicate Host header | 403 |
| Malformed Host header | 403 |
| Valid arbitrary Host without Origin | 200, intentionally retained for native clients |

Six focused suites covering socket policy, outbound request bounds, Firebase setup/routes, static UI,
and generic framework errors passed **91/91** in 4.4 seconds. This closes the transport-removal,
Origin/Host, bounded-request, OAuth, static-path, and generic-error residuals owned by SEC-16.

## Security parents that remain open

### SEC-03

Current source and first-party live REST, Socket.IO, and attachment traffic are clean. The remaining
work is owner/deployment work:

1. confirm every retained client is migrated or retired;
2. rotate the reusable shared password after the final possible legacy-query use;
3. prove the old HTTP password fails and its existing sockets disconnect; and
4. purge or safely filter the historical Caddy logs. The 2026-08-31 host audit found 27 plain and 59
   compressed query-credential markers, so a clean local scan cannot clear that older host evidence.

### SEC-09

Fresh V3 enrollment, sealed key custody, foreground/background/process-death delivery, process wake,
and revocation suppression passed on the current Play candidate. Still required are exact-candidate
locked-admission/unlock-drain, genuine replay, physical cross-account/cross-device rejection, live
rotation/overlap/expiry/isolation, same-candidate downgrade rejection, and HTTPS enrollment. A second
physical device or purpose-built injection setup is needed for several of these. The owner must also
decide whether incompatible legacy backup tables may be destroyed and vacuumed.

### SEC-12

This is external owner work: confirm Google session/password rotation, obtain GitHub Support's remote
object purge/disposition, and enable repository push protection plus the history-aware secret gate.

### SEC-13

Helper retirement, package exclusion, runtime absence, arm64 launch, and local role inspection pass.
Formal closure still requires the final Developer-ID-signed arm64 package to exercise Contacts and one
owner-approved plain-text AppleScript send, then pass the production package/tamper verifier. Running
those actions on today's ad-hoc package would be only a preflight and would need repetition.

## Whole-plan position

Closing SEC-04 and SEC-16 moves the remediation ledger to **57 of 70 complete, with 13 open**:

- release/hosted/signing: REL-01, REL-02, CI-03, PKG-06, RELEASE-05;
- security: SEC-03, SEC-09, SEC-12, SEC-13;
- packaged live/runbook closure: LIVE-01, DOC-03, DOC-04; and
- separately deferred product feature work: FEATURE-08.

After the destructive revocation test, the owner separately approved the app's explicit Disconnect
warning and creation of a replacement scoped credential. The Samsung cleared its old local account,
returned to `Get Started`, paired with the replacement, completed a fresh sync, and reached Messages
without a reconnecting banner. The replacement returned 200 over HTTP and Socket.IO, has one active
Keychain-sealed V3 FCM row, and retained Android notification permission. Contacts access remained
unrequested. The one-time bearer was dismissed, never entered the clipboard, was cleared from test
memory, and is not reproduced in this report.
