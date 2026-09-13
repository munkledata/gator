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
the Developer-ID-signed evidence required by SEC-13, release-plan item REL-02, and RELEASE-05.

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

### Sanitized command record

The focused selection above is reproduced by this repository-root command. The six explicit files
contain 8, 21, 37, 6, 12, and 7 cases respectively, totaling 91:

```sh
node_modules/.bin/tsx --test \
  packages/bbd/test/socketPolicy.test.ts \
  packages/bbd/test/outboundRequest.test.ts \
  packages/bbd/test/firebaseSetup.test.ts \
  packages/bbd/test/firebaseSetupRoutes.test.ts \
  packages/bbd/test/staticUi.test.ts \
  packages/bbd/test/frameworkErrors.test.ts
```

A documentation-boundary repeat on 2026-09-10 passed **91**, failed **0**, and finished in 4.1
seconds under the current shell's Node 26.8.2. That repeat confirms the literal command and unchanged
source behavior; it is not a substitute for the exact Node 24.19.0 hosted release gate.

The live HTTP scope matrix was executed from an in-memory Node session with the base URL and bearer
held outside URLs and process arguments. This is the retained, privacy-safe probe definition; the
actual private address and one-time bearer were deliberately omitted and later cleared:

```js
const probes = [
  ["GET", "/api/v1/server/info", 200],
  ["GET", "/api/v1/admin/device-credentials", 403],
  ["POST", "/api/v1/admin/device-credentials/issue", 403],
  ["GET", "/api/v1/webhook", 403],
  ["POST", "/api/v1/webhook", 403],
  ["DELETE", "/api/v1/webhook/nonexistent-sec04", 403],
  ["GET", "/api/v1/config", 403],
  ["GET", "/api/v1/config/snapshot", 403],
  ["POST", "/api/v1/admin/config", 403],
  ["GET", "/api/v1/devices", 403],
  ["DELETE", "/api/v1/devices/00000000-0000-4000-8000-000000000001", 403]
];
```

The Socket.IO checks used the same in-memory bearer only through `auth.token`. The attachment check
used the authenticated attachment metadata operation followed by an HTTP `Range: bytes=0-0` read.
The Engine.IO/Host/Origin matrix used unauthenticated polling handshakes plus raw HTTP for duplicated
and malformed `Host` fields. In each case, only the status, fixed error type, and header presence were
retained; response bodies, private coordinates, identifiers, and user data were not logged.

## LIVE-01 — partial launchd/Keychain closure

The saved Auto Start method was `unset`; no Gator LaunchAgent job, plist, partial plist, or retired
watchdog existed before the drill. The live database had one bound Android device with a nonempty V1
at-rest push-key envelope, so this run could prove Keychain-backed use rather than only process
startup. V1 names the Keychain-backed vault envelope stored in SQLite; the Android candidate
separately uses the V3 encrypted push wire protocol.

The current `AutoStartService` created a temporary `com.gator.server.plist` without changing saved
configuration. It was a current-user-owned, regular, single-link `0644` file with the exact installed
Gator executable, `RunAtLoad=true`, `KeepAlive=false`, and no environment or secondary log paths.
After an identity-checked graceful stop, `launchctl bootstrap` started the exact installed executable
as that job. Health returned 200 with exact `{"ok":true}`; the config and encrypted device envelope
hashes were unchanged; no fixed Keychain, Auto Start, secret-storage, or backend-crash marker appeared;
and no SecurityAgent prompt appeared during the bounded observation.

While Gator was owned by the temporary launchd job, its dashboard sent one test notification. The
server reported one successful device delivery, the Android process was awake, and Samsung's
notification metadata showed a new package-owned record timestamped within 53 seconds. This proves
the launchd-started package obtained the Keychain data key, authenticated the stored envelope, and
used the unwrapped device key for a real encrypted push without an approval prompt.

Cleanup used the exact job label. `launchctl bootout` stopped that PID, the saved `unset` setting had
already reconciled the transient plist away, and a normal launch restored one exact installed Gator
process plus healthy HTTP. Final checks found no loaded job or plist, no config/envelope change, no
failure marker or SecurityAgent process, and the Samsung remained connected with its app process
alive.

The mutating command sequence, with the current user ID and home directory expanded by macOS, was:

```sh
/opt/homebrew/opt/node@24/bin/node --import tsx --input-type=module -e '
import { AutoStartService } from "./packages/bbd/src/host-platform/autoStart.ts";
import { createConsoleLogger } from "./packages/bbd/src/core/logger.ts";
const service = new AutoStartService({
  programPath: "/Applications/Gator.app/Contents/MacOS/Gator",
  logger: createConsoleLogger("live01-autostart")
});
await service.apply("login-item");
if (service.status().state !== "enabled_next_login") throw new Error("not enabled");
'

launchctl bootstrap "gui/$(id -u)" \
  "$HOME/Library/LaunchAgents/com.gator.server.plist"
launchctl print "gui/$(id -u)/com.gator.server"
curl --max-time 5 http://127.0.0.1:1234/api/v1/health
launchctl bootout "gui/$(id -u)/com.gator.server"
```

The process stop, dashboard action, bounded SecurityAgent observation, metadata-only database/hash
checks, and normal relaunch were orchestrated in memory so no bearer, envelope, device identifier, or
private UI content entered a command argument or this report.

This closes the current-package launchd/Keychain seam in LIVE-01. It does not prove a literal
logout/login cycle and must be repeated on the final Developer-ID-signed candidate. LIVE-01 remains
open for the live iMessage fanout, public zrok hop or disable disposition, injected database/helper
recovery, aggregate watchdog behavior, and historical-host owner dispositions.

## SEC-03 — physical staging route closed

On 2026-09-13, a same-signer local Android build from companion commit `dc32380` was installed on the
physical Samsung without clearing app data. The phone paired with one newly issued standard
non-admin scoped credential. Its server-management screen then received and displayed the exact
proposed destination `https://gator-next.munkledata.com`; approval required the existing shared
password. After approval, the screen reported the scoped credential active and the staged server
reachable. The temporary ADB reverse mapping was removed completely and the same HTTPS destination
remained reachable, which rules out a hidden USB-tunnel dependency.

The credential's privacy-safe metadata showed it was active and used after issuance. No bearer or
password was printed, placed in a URL or command argument, or retained in the Mac clipboard. The
bounded Caddy access-log delta was:

- 64 requests for the staging hostname, including 16 API requests;
- two Socket.IO requests and two successful WebSocket upgrades;
- 63 successful responses and one unrelated 401 request to a nonexistent force-reset route;
- zero other 4xx responses and zero 5xx responses;
- 17 Authorization headers observed and all 17 redacted; and
- zero credential query markers, unredacted Authorization headers, or device-token-prefix markers.

The matching `bbd.log` delta added no lines and therefore contained zero new legacy-auth warnings,
credential query markers, device-token-prefix markers, authorization values, or errors. This closes
the physical-Samsung/staging condition for SEC-03. It does not close the parent item: the separate
older production authority must still be migrated to the remediated build and have its shared
password rotated, or be explicitly retired, before the 62 historical credential-marker lines receive
their safe final disposition.

## Security parents that remain open

### SEC-03

Local source, packaging, installation, orphan cleanup, and password rotation are complete at commit
`2e4f287a96ec1ccfdf19d9f00f5993c601059c6f`. The installed ARM64 package is clean-source and passed
the package verifier. Live checks on this Mac proved all three HTTP query aliases and all five retired
Socket.IO forms fail with fixed redacted warnings, while Bearer and `auth.password` remain usable.
The two-save rotation disconnected the temporary password's existing socket, rejected its later HTTP
and Socket.IO use, accepted the final password on both transports, and placed none of the test values
in `bbd.log`. Credential inventory moved from two active/one orphan to one active/one bound/zero
orphan; the Samsung registration remained present.

The physical-Samsung capture through `https://gator-next.munkledata.com` is now complete: scoped
pairing, address approval, direct HTTPS reachability without ADB forwarding, and credential-free
Caddy/local-log deltas all passed. One deployment fact keeps SEC-03 open. The production Caddy
hostname fronts a separate older Gator on another Mac, not this remediated listener. Its 62
credential-marker lines remain intact because one `guid` request succeeded on 2026-08-31. The owner
directed that production remain unchanged until the new build was proven; that proof now exists, but
the older authority still must be migrated and have its shared password rotated, or be explicitly
retired, before the historical lines can receive their safe final disposition.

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

After the 2026-09-12 extraction of three release gates, the current remediation ledger is **57 of 67
complete, with 10 open**. At the time of this validation it was the former 57-of-70 combined ledger.

- remediation-owned release/package evidence: PKG-06 and RELEASE-05;
- security: SEC-03, SEC-09, SEC-12, SEC-13;
- packaged live/runbook closure: LIVE-01, DOC-03, DOC-04; and
- separately deferred product feature work: FEATURE-08.

REL-01, REL-02, and CI-03 retain their open status in
[`../RELEASE_PLAN_2026-09-12.md`](../RELEASE_PLAN_2026-09-12.md); they no longer count as remediation
items.

After the destructive revocation test, the owner separately approved the app's explicit Disconnect
warning and creation of a replacement scoped credential. The Samsung cleared its old local account,
returned to `Get Started`, paired with the replacement, completed a fresh sync, and reached Messages
without a reconnecting banner. The replacement returned 200 over HTTP and Socket.IO, has one active
FCM row whose key is held in a V1 Keychain-backed at-rest envelope, uses the V3 encrypted push
protocol, and retained Android notification permission. Contacts access remained unrequested. The
one-time bearer was dismissed, never entered the clipboard, was cleared from test memory, and is not
reproduced in this report.
