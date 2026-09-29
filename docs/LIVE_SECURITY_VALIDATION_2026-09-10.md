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
the Developer-ID-signed evidence required by release-plan items `REL-02` and `RELEASE-05`; the former
`SEC-13` exact-candidate requirement was transferred to `REL-02`.

Later SEC-09 closure evidence on 2026-09-13 used Play Internal Android version `0.1.46`/63, source
commit `dc32380c6cb17d85e7ab08c4d5b9118660f763c8` and release commit
`a1ba9af51c46aac08f9c00e2c7c84762bb78cb2b`, plus the clean installed Gator 2.0.15 package at commit
`eb44ec0539f13fd6b040ac28d03413d051fde171`. The earlier sections remain bound to the v62 and
`8efc5963` artifacts listed above unless they explicitly name the later artifacts.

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

### Read-only health and Caddy-tunnel checkpoint — 2026-09-13

ARCH-05's recorded owner policy adds no health-polling watchdog. A read-only launchd inventory found
no loaded `com.gator.watchdog` or `com.gator.server` job; the separately loaded
`com.munkledata.gator-caddy-tunnel` job is an ingress transport, not a watchdog. The packaged
dashboard's authenticated local-admin aggregate was observed successfully and reported the running
required services ready with overall health healthy. Public liveness remained the deliberately
minimal HTTP 200 response rather than exposing subsystem details.

Both Gator listeners were loopback-only. The persistent SSH reverse tunnel connected Caddy's
loopback-only `127.0.0.1:2284` upstream to Gator at `127.0.0.1:1234`; its loaded LaunchAgent, remote
listener, and forwarded response were healthy. Through the selected Caddy ingress, public TLS and
`/api/v1/ping` returned 200, the public root remained the static landing page, and the already-recorded
authenticated API and Socket.IO Samsung traffic completed without a 5xx response. These were
read-only status and request observations; this checkpoint changed no Gator setting, credential,
device registration, process, LaunchAgent, Caddy configuration, or repository dependency.

This supplies the current-package live health observation required by LIVE-01 and is consistent with
ARCH-05's explicit no-watchdog policy. The following dated checkpoints disposition the zrok and
retired-helper clauses and exercise bounded database recovery.

### zrok and retired-helper disposition — 2026-09-13

The owner selected the already-validated Caddy path as this deployment's ingress and directed the
audit to finish items that do not require another public transport. zrok is therefore deliberately
disabled and not applicable to this deployment. A read-only check found zero zrok processes and no
standard zrok v2 profile, while the selected Caddy-tunnel LaunchAgent and forwarded health response
remained active. No zrok token was created and no zrok listener was started.

The opaque Private API helper is retired and is also not applicable to the failure-injection clause.
The installed current Gator package contained zero `private-api` directories, dynamic libraries, or
matching helper files, and the process inventory contained zero matching helper processes. Injecting
a failure into an absent component would not test a production path.

### Isolated bounded `chat.db` recovery drill — 2026-09-13

At source commit `7ba80144e786`, one temporary runner invoked the production `startBbdBackend`
composition on this Mac with an isolated owner-only state root, a synthetic SQLite `chat.db`, an
in-memory password and secret store, loopback-only networking, and fail-closed host/network adapters.
It did not read, rename, lock, write, or change permissions on Apple's real Messages database, the
installed Gator state, a Keychain item, a host service, or a registered device.

The runner began an exclusive transaction on only the synthetic database and held it through the
reader's bounded busy timeout. The read-path health then reported its fixed degraded/retry state and
the contained failure log confirmed that the message cursor stayed unchanged. The loopback liveness
route continued to return HTTP 200, proving the daemon remained alive. After the lock was released,
one synthetic message was inserted. The read path returned to healthy and a reconnect-disabled
Socket.IO observer received exactly one `new-message` whose top-level chat association matched its
first hydrated chat and whose sender object was present. The count remained one through an additional
six-second reconciliation tick. Strict daemon shutdown completed, and the temporary state and runner
were removed; the repository worktree returned to clean.

This is live execution of the production daemon composition rather than a repository test. It closes
the transient-query retry mechanics without risking the real database. It does not claim that a
startup failure automatically recovers: current startup behavior deliberately boots against an empty
fallback database and requires restart after Full Disk Access becomes available.

### Historical-host posture recheck — 2026-09-13

The same bounded, read-only command families recorded in the 2026-08-31 historical-host report were
rerun locally and, where applicable, through the existing authenticated host connection. Counts,
booleans, policy states, and route classes were retained; no peer/device name, address, hostname,
credential, private configuration body, log line, or protected user content was recorded. No service
or setting was changed.

- **SSH and inherited Full Disk Access — open.** The current Mac has no port 22 listener or matching
  SSH FDA row. The historical Mac still has two wildcard port 22 listeners; only `UsePAM yes` was
  explicitly readable, and its SSH wrapper retains FDA. SSH also carries the staging tunnel, so any
  authentication, listener, or FDA change requires a lockout-safe maintenance window.
- **Chrome Remote Desktop — open.** Three host processes remain on both Macs. Accessibility and Screen
  Capture remain allowed; Remote Desktop is denied only on the current Mac. Disable/re-enroll or
  explicitly accept the retained remote-control path.
- **Tailscale — open except for the old stale-peer subfinding.** Both Macs are online with ShieldsUp
  off. The prior greater-than-30-day stale peer is no longer present. The historical Mac still
  advertises default/exit routes; the current Mac uses it as an exit node and staging uses this path.
  A policy change can therefore break staging or current Internet routing.
- **Caddy and local admin API — open.** The current Mac runs only the intentional staging reverse
  tunnel. Historical Caddy still owns the public listeners, obsolete legacy route, loopback
  unauthenticated admin API, and production/staging/media routes. Remove or harden one validated route
  at a time, or explicitly accept each retained route and the admin API.
- **AirPlay and Continuity — open.** AirPlay ports and two Continuity listeners remain non-loopback on
  both Macs. Disable or explicitly accept the sharing surface.
- **Firewall — open.** The current Mac firewall is disabled with seven exceptions. The historical
  firewall is enabled but not stealth/block-all and retains 20 exceptions. Hardening needs explicit
  allowances for Caddy, SSH/Tailscale, and the retained remote-control path.
- **Docker helper — open.** Docker and `dockerd` are inactive, but root `vmnetd` and its mode-`0666`
  socket remain on both Macs. Remove/unload or explicitly accept the dormant helper.
- **Plex and Immich — open.** Neither runs locally. Historical Caddy still publishes both routes, and
  Plex points to another LAN host. Confirm use before removing Plex; remove the unused Immich route or
  explicitly accept it.
- **Wildcard/origin DNS — open.** A random sibling still resolves to the same public origin as the
  direct record. Inventory deliberate sibling names, then narrow DNS or explicitly accept
  wildcard-like routing.
- **Backups — open.** Neither Mac has a Time Machine destination or a detected common third-party
  backup agent. Historical Gator state and Caddy now report Included with no exclusion xattr. This
  contradicts the August claim that Gator state was excluded; no destination means the state is still
  not backed up. Choose an encrypted backup and sensitive-state policy.

Every still-open finding needs an owner decision: a controlled change or explicit risk acceptance
with a rationale. The audit does not convert retained exposure into acceptance on the owner's behalf.

### LIVE-01 owner-decision checkpoint — 2026-09-15

The owner made the following explicit operational decisions for the historical-host findings:

- **SSH — retained and accepted.** SSH remains necessary for remote administration and the staging
  tunnel. The owner accepts the currently observed password-capable/listener scope and inherited Full
  Disk Access exposure.
- **Chrome Remote Desktop — retained and accepted.** It remains necessary for owner remote recovery
  and control. The owner accepts its current Accessibility, Screen Capture, and related privacy
  grants.
- **Tailscale — retained and accepted.** It remains necessary for private routing, exit-node use, and
  staging. The owner accepts ShieldsUp being off and the advertised routes. The local Tailscale
  backend is currently `Stopped`, and the staging route currently returns HTTP 502; that is an
  operational failure, not evidence of a working retained path.
- **Plex public Caddy ingress — retained and accepted.** It remains intentional remote-media access.
  The route currently returns HTTP 502 because its LAN backend is unreachable; that operational
  failure is not waived by accepting the route's exposure.

The owner directed that AirPlay Receiver be disabled on both Macs while Handoff remains enabled.
That change is in progress and is not claimed complete until separately verified. No broader Caddy
decision is inferred: the production and staging routes and loopback administration API remain
pending, and the owner explicitly excluded changes to the obsolete legacy and Immich routes from
this action. Firewall policy, the dormant Docker helper, and wildcard/origin DNS also remain pending.
These decisions advance the historical-host disposition clause but do not close `LIVE-01`.

### Live SMS shared-path preflight — 2026-09-14

The installed Gator `2.0.15-bbd` package and Play-installed Android `0.1.47` (`versionCode 64`, source
commit `fa6e907beb776fc690cc392f7268d772705bf717`, release commit
`e22aacdca959c2e04f0a83a205bd7c012644acf6`) completed one owner-approved outbound SMS preflight
through the selected Caddy ingress. The Samsung paired with a newly issued non-admin credential
carrying the ordinary message and self-push scopes. The live database then held exactly one FCM
device bound to that active credential with a nonempty V1 Keychain-backed at-rest key envelope, while
Android notification access and the app's Message Notifications setting were enabled.

One harmless one-word SMS was sent exactly once to an existing owner-approved five-digit short-code
thread through the authenticated text-send operation with an idempotency key. The operation returned
HTTP and envelope status 200 over the supported AppleScript path. The exact thread's live `chat.db`
message count increased by one and its maximum row advanced. A reconnect-disabled Socket.IO observer
and an owned public-HTTPS webhook each received exactly one `new-message`; both reported matching
chat association, a present sender object, service `SMS`, and `isFromMe=true`, and both produced the
same SHA-256 message-GUID digest. The webhook signature validated. Both counts remained one through
an additional 31-second reconciliation window, and no inbound reply arrived.

With Gator backgrounded at send time, the phone's sanitized App Logs recorded exactly one
`fcm.push_received [event:new-message|source:background]` at the matching minute. A visible Android
notification was neither expected nor used as evidence because the companion deliberately suppresses
alerts for the account's own outgoing message. This breadcrumb proves physical FCM callback arrival;
it does not independently instrument the V3 authentication/decryption step. The observer retained no
message text, destination, raw payload, credential, or raw message GUID.

The evidence used read-only SQLite queries, sanitized ADB state/screens, an in-memory scoped
Socket.IO observer, and an in-memory HMAC-validating webhook receiver. The only external write was
the single owner-approved authenticated send. No bearer, webhook secret, destination, raw payload,
or raw message GUID was written to an evidence or repository file.

This proves an exact-once live socket/webhook delivery and phone FCM arrival across the shared Apple
Messages SMS path. It does **not** close LIVE-01: the checklist requires a newly arriving iMessage,
whereas this event was outbound and its service was SMS. After evidence capture, the exact temporary
webhook, runtime Caddy route, reverse tunnel, local receiver, and remote recovery snapshot were
removed. The ordinary staging route remained healthy and the phone remained paired. A new bounded
owned receiver/webhook must be created for the remaining inbound-iMessage run.

### Live inbound iMessage three-sink observation — 2026-09-16

The scoped Socket.IO observer began from an armed zero-event baseline. During the bounded capture
window it received two `new-message` events: one separate self/outgoing event and one newly arriving
inbound iMessage. The inbound event appeared exactly once, the observer reported no errors, and
Gator's durable cursor processed the newest message row.

The owned signed public-HTTPS webhook access log recorded exactly one successful HTTP 204 delivery at
the inbound event's matching time and no retry. One earlier 204 corresponded to the separate outgoing
event and was not counted as the inbound delivery. The paired Samsung was connected, awake, unlocked,
and running Gator; its sanitized encrypted-notification activity advanced once about one second after
the inbound event. No message content, participant, credential, raw GUID, raw payload, or private
endpoint was retained.

Together with the 2026-09-14 field-level shared-path preflight, this closes the literal newly arriving
iMessage Socket.IO/webhook/encrypted-push seam without conflating the separate outgoing event.

Cleanup disconnected the raw Socket.IO observer, cleared its token-bearing in-memory object, closed
the temporary developer console, revoked the scoped `LIVE-01 temporary observer` credential, deleted
the exact temporary webhook, removed the exact runtime Caddy route, stopped the reverse SSH tunnel,
and closed the loopback receiver. Post-cleanup checks found zero active credentials with that name,
zero matching webhooks, zero matching Caddy routes, no reverse listener or tunnel process, and no
listener on local port 1235; the ordinary Gator dashboard still returned HTTP 200. No Caddy recovery
snapshot was created for this run.

### LIVE-01 remaining boundary — 2026-09-16

The current-package launchd/Keychain, health/no-watchdog, bounded database-recovery, and newly
arriving iMessage three-sink seams are closed. zrok and the retired helper are explicitly not
applicable. The final Developer-ID-signed launchd/Keychain repetition is transferred, not waived, to
release-plan item `REL-02`; it is release-candidate evidence and no longer blocks remediation closure.

LIVE-01 remains unchecked solely because the required historical-host disposition is incomplete.
The report still records AirPlay disablement as unverified and lacks final disposition/rationale for
Handoff, the production/staging/obsolete/Immich Caddy routes and loopback admin API, firewall policy,
the dormant Docker helper, wildcard/origin DNS, and the separately listed backup finding. SSH,
Chrome Remote Desktop, Tailscale, and Plex have explicit acceptances; their stopped/HTTP-502 states
remain operational caveats, not evidence of working retained paths.

A literal logout/login cycle remains unproven, but it is not a literal LIVE-01 checklist requirement.

### Historical-host re-audit and pending decisions — 2026-09-16

A read-only host recheck made no host, service, DNS, or credential change. It found:

- **AirPlay Receiver remains active on both Macs.** Each host advertises the AirPlay services and
  retains wildcard listeners on ports 5000 and 7000. HTTP 403 responses only show that an inadmissible
  test client was rejected; they do not prove the receiver is disabled. On macOS 27 the supported
  Settings control requires interactive owner authorization, and no supported noninteractive setter
  exists. The audit did not write an undocumented preference to bypass that authorization.
- **Handoff/Continuity remains active.** The owner previously chose to retain Handoff, but must still
  explicitly accept its local wireless/LAN listener surface with that continuity rationale.
- **The staging tunnel failure is explained.** Its LaunchAgent is loaded and retrying, but each SSH
  attempt times out because the current Mac's Tailscale backend is stopped and the private target is
  unreachable. Starting Tailscale may also restore the configured exit-node routing, so that network
  change was left for an attended session; this availability issue is separate from accepting the
  staging route's exposure.
- **Caddy still has five ordinary routes.** Production Gator is healthy. Staging, obsolete legacy,
  Plex, and Immich currently return 502. Production and temporary staging are intentional; Plex was
  already accepted. The obsolete bare proxy and unused Immich route should be removed or explicitly
  accepted. The unauthenticated Caddy admin API is exactly loopback-bound, rejects LAN access and a
  spoofed Host header, and uses owner-only config/environment files; retaining that local boundary
  still needs an explicit acceptance.
- **Firewall policy remains broad.** The current Mac firewall is disabled with seven exceptions. The
  historical Mac firewall is enabled with stealth and block-all off, signed-software auto-allow on,
  and 20 exceptions including legacy Python, Ruby, SMB, and Gator entries. Lockout-safe hardening or
  explicit acceptance remains required because SSH, Chrome Remote Desktop, Tailscale, Caddy, and Plex
  are intentionally retained.
- **The dormant Docker helper remains on both Macs.** Docker and `dockerd` are inactive, but the root
  helper and its mode-`0666` socket remain. Remove it if Docker is unused or explicitly accept it for
  local Docker development.
- **Wildcard-like DNS remains.** A nonexistent sibling resolves to the same direct public origin.
  Narrow it to explicit production/staging/Plex names or accept the larger public namespace and
  direct-origin exposure.
- **No off-device backup is configured.** Neither Mac has a Time Machine destination or detected
  common third-party backup agent, and the current Mac has no local snapshot. FileVault is enabled.
  Gator's live state is currently excluded on both Macs, correcting the 2026-09-13 statement that the
  historical state was Included. On the current Mac the separate owner-only stopped-state backup tree
  is Included, but without a destination neither inclusion nor exclusion protects against disk loss.
  Configure an encrypted off-device backup or explicitly accept the availability risk and track it as
  operations work.

The recommended disposition is to finish the already-selected AirPlay disablement; retain and accept
Handoff, production/staging/Plex ingress, and the loopback-only Caddy admin API; remove the obsolete
legacy and Immich routes plus unused Docker helpers; narrow wildcard DNS; and configure encrypted
off-device backups. Firewall changes need a lockout-safe maintenance window. Any recommendation not
implemented and verified must instead receive explicit owner acceptance with its current risk stated;
a future intention alone does not satisfy LIVE-01.

### Owner dispositions and live changes — 2026-09-16 (AirPlay authorization pending)

This section supersedes the pending-decision status above while preserving it as a dated audit
snapshot. The owner made these final decisions for every finding except AirPlay Receiver:

- Handoff is retained for Apple-device continuity, with its local wireless/LAN surface accepted. The
  previous explicit acceptances for SSH, Chrome Remote Desktop, Tailscale, and Plex remain in force.
- Production, staging, and Plex Caddy ingress are retained for the live service, local-build
  validation, and remote media. The loopback-only, LAN/host-spoof-rejecting Caddy admin API is retained
  with the risk that a compromised local account could use it. The obsolete bare legacy proxy and
  unused Immich/photo route were selected for removal.
- The inactive Docker privileged helpers are explicitly retained for Docker Desktop/local development.
  The owner accepts the root-helper and mode-`0666` socket risk. This decision supersedes the earlier
  recommendation to remove those helpers.
- The current Mac's disabled firewall and the historical Mac's broad-exception firewall are
  temporarily accepted to preserve the owner's current development and remote-access setup. A
  lockout-safe hardening window remains an operations follow-up.
- Wildcard-like DNS/direct-origin exposure is temporarily accepted; narrowing it to explicit
  production, staging, and Plex records remains an operations follow-up.
- The lack of an encrypted off-device backup is temporarily accepted as an availability and disk-loss
  risk. Configuring one remains an operations follow-up; an Included or Excluded Time Machine status
  alone is not backup evidence.

The accepted live changes were then exercised with sanitized output. `/usr/local/bin/tailscale up`
returned successfully; Tailscale reported Running/online, ordinary Internet access returned HTTP 200,
the existing staging LaunchAgent was running, and its historical-host loopback listener returned. A
full Caddy rollback snapshot was saved under the owner's `~/caddy/rollback` directory with mode
`0600`. A candidate generated from the matching persisted configuration removed original route index
4 before original route index 1 so array shifting could not target retained Plex. The custom Caddy
binary validated the candidate before `/load` was used. Post-load checks found exactly three routes,
production and staging each returned HTTP 200, Plex remained at its pre-existing HTTP 502 while its
backend was unavailable, both selected route signatures were absent, the saved config remained mode
`0600`, and normalized runtime and disk configurations matched. The rollback snapshot remains
available.

AirPlay Receiver is the only unfinished owner action. After the owner completed Apple's interactive
authorization, the current Mac's System Settings toggle read `off` and independent inspection found
zero TCP listeners on ports 5000 and 7000. The historical Mac still had four listeners across those
ports and will be disabled later by the owner. No preference bypass is authorized or claimed. Until
that receiver is disabled and rechecked, `LIVE-01` and the aggregate `DOC-04` remain open.

### DOC-03 remediation closure — 2026-09-16

The canonical operator and RCS runbooks contain the supported install/upgrade/rollback, stopped-state
backup/restore, password and device revocation, Keychain failure, RCS recovery, public-ingress
containment, redacted log collection, incident response, optional-watchdog, and release-verification
procedures. The focused operator-runbook suite passed all five checks for repository-local links,
fail-closed release guidance, recovery and incident boundaries, watchdog quarantine, and synthetic
examples.

Dated live evidence supplies both halves of the remediation incident drill: the 2026-09-10 scoped
credential revocation prevented later HTTP, Socket.IO, and push use, and the 2026-09-16 owned public
HTTPS exercise removed its exact Caddy route, reverse tunnel, webhook, and loopback receiver before
confirming their absence. The current deployment deliberately retains no watchdog, so a watchdog
drill is not applicable. A destructive live RCS unpair is not a literal DOC-03 completion condition;
the reviewed recovery procedure remains in `docs/RCS_RUNBOOK.md`.

Final Developer-ID execution, clean-Mac acceptance, production-like installation, and matching
binary/state rollback are release-candidate evidence retained under `REL-02` and `RELEASE-05`. They
remain mandatory before publication but no longer block the remediation documentation item. DOC-03
is therefore complete without claiming that the separate release plan has passed.

### Current remediation position — 2026-09-16

The canonical remediation ledger is now **64 of 66 complete**. Only `LIVE-01` and `DOC-04` remain:
`LIVE-01` needs AirPlay Receiver disablement and post-change verification on the historical Mac, and
`DOC-04` is the final evidence reconciliation after that live check closes. The separate release plan
remains **0 of 4** and mandatory before production publication.

### LIVE-01 and DOC-04 closure — 2026-09-18

The owner completed the remaining interactive action on the historical Mac. A read-only Chrome
Remote Desktop view showed **AirPlay Receiver off** in System Settings. An independent SSH check then
reported zero TCP listeners on ports 5000 and 7000, compared with four before the change. The older
`ReceiverDisabled` defaults probe returned `unset` both before and after the change and is therefore
non-authoritative; it is not used as evidence of the result.

The current Mac had already shown its AirPlay Receiver toggle off with zero listeners. Every other
historical-host finding has a dated removal, retained-service rationale, or explicitly accepted
residual risk above. This closes `LIVE-01`. Final ledger reconciliation found all 66 remediation items
checked and none open, so `DOC-04` and the remediation plan are also closed. The four separate release
gates remain 0 of 4 and mandatory before publication.

## SEC-03 — closed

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
the physical-Samsung/staging condition for SEC-03.

On 2026-09-13, the sole owner removed migration, rotation, retirement, and historical-log disposition
for the separate older production authority from SEC-03's acceptance scope. The older authority and
its 62 historical credential-marker lines remain an explicitly accepted, unvalidated residual; this
closure does not claim that server is remediated. With that scope decision, the active authority's
source, package, password rotation, scoped client, direct HTTPS transport, and credential-free log
evidence satisfy SEC-03, so the parent item is closed.

## SEC-09 — closed

The physical evidence has two deliberately separate candidate boundaries. Play version `0.1.45`/62
previously passed fresh V3 enrollment plus real encrypted Firebase delivery in foreground,
background, and after Android process death, including process wake and revocation suppression. The
FCM production paths are unchanged in Play version `0.1.46`/63. Tonight v63 completed a fresh scoped
enrollment through `https://gator-next.munkledata.com`; its credential authenticated, one bound FCM
row was created with a Keychain-sealed `v1.*.*.*` push-key envelope, and the matching Caddy API
requests returned 200 with every observed Authorization header redacted and no credential query
marker.

A v63 test push was not repeated because the macOS accessibility automation used to drive Gator hung
after the backend restart and health were verified. No delivery result is claimed for that attempt.
Same-candidate test delivery is not part of SEC-09's literal completion rule, and the candidate's FCM
code paths are unchanged from the physically exercised v62 build.

The candidate-applicable Node 24 registration/lifecycle tests pass 86/86, and the durable dispatcher
passes 23/23. Matching server protocol/crypto/registration/rotation/persistence/composition tests pass
19/19. They cover locked admission and unlock drain, durable replay rejection across restart,
cross-account/device binding, rotation, overlap, expiry, revocation/isolation, and no downgrade after
V3 migration. Because the encrypted V3 payload uses a random 256-bit device key unrelated to the
shared password, a captured frame provides no cheap password oracle; unsupported devices receive
metadata only.

Current source commit `1c1d5e18` adds migration 13 to drop incompatible legacy backup tables and use
a durable marker plus strict WAL checkpoint, `VACUUM`, and final checkpoint before considering their
old bytes purged. Its two focused database files pass 75/75 and the direct BBD TypeScript check
passes. This migration was not in the live Gator bytes: the clean installed package records commit
`eb44ec05` and the live database remains at migration 12. A read-only check nevertheless found zero
exact legacy backup tables, an empty redacted `config.password`, no `password` envelope in the
`secrets` row, and one versioned shared-password verifier. This separates source migration proof from
installed evidence instead of claiming migration 13 ran tonight.

The earlier expanded physical blocker list is superseded as a closure gate. Its locked, replay,
binding, rotation, overlap, expiry, isolation, and downgrade cases are deterministic test evidence,
not claimed physical results. A broader same-candidate physical matrix may still be repeated under
release/device validation, but every literal SEC-09 `Done when` condition is satisfied.

## Security reconciliation after the live session

### SEC-12 — closed with an accepted residual risk

On 2026-09-13, the owner confirmed the leaked Google session cookies were revoked by signing the
affected sessions out online and accepted not changing the account password as a defense-in-depth
residual. GitHub Support ticket **Clear Cached Views**
([`#4755306`](https://support.github.com/ticket/personal/0/4755306)) records the affected fork
network, commit, paths, locally observed pull-request-ref count, and upstream raw URL without
including credential contents. The local rewrite has no current branch or tag containing the old
commit, but this clone retains the object through a rewrite-era reflog; the heads-only fetched
rewrite set cannot prove GitHub's hidden pull-request-ref state. Header-only checks show both
affected paths returning `404` through the cleaned private fork and `200` through the upstream
network, so this does not claim remote or local object deletion. The owner accepts that continuing
exposure pending GitHub's disposition. GitHub reports push protection, branch protection, and
rulesets unavailable for the current private-repository plan, while hosted run
[`33361093413`](https://github.com/munkledata/gator/actions/runs/33361093413)
passed the harmless-canary, reachable-ref history, and checkout-tree secret-scanner steps. That CI
is not a required server-side gate, and the local staged guard remains bypassable with
`--no-verify`. The owner explicitly accepts those exceptions until the repository becomes eligible.
These recorded external actions close SEC-12 by owner-approved exception and residual-risk
acceptance, not by claiming deletion or enforceable push
blocking. Record GitHub's response and recheck both paths; reopen SEC-12 for owner disposition if
either remains reachable, and enable push protection when the repository becomes eligible.

### SEC-13 — remediation closure recorded 2026-09-15

At this report's original checkpoint, helper retirement, package exclusion, runtime absence, ARM64
launch, and local role inspection passed. Later local evidence also recorded Contacts availability
and one owner-approved plain-text AppleScript send. Together with the source and focused-test record,
that satisfies `SEC-13`'s remediation-owned security boundary: production has no helper admission or
injection path, and packaging rejects the retired tree and unreviewed entitlements.

The final Developer-ID-signed ARM64 artifact must still repeat Contacts and plain-text send, then pass
the production signature, Team-ID, entitlement, no-helper/no-injection, and tamper checks. On
2026-09-15 the owner transferred that exact release-candidate evidence to `REL-02`; it remains
mandatory in the release plan and is not waived by the remediation closure.

## Historical whole-plan position at this checkpoint

The count and open-item grouping below describe this report's earlier checkpoint. Later `FEATURE-08`,
`SEC-13`, and `PKG-06` closures plus the `RELEASE-05` release-plan transfer supersede them; the
canonical remediation and release plans own the current counts.

After the 2026-09-12 extraction of three release gates and the 2026-09-13 SEC-03, SEC-09, and SEC-12
closures, the current remediation ledger is **60 of 67 complete, with 7 open**. At the start of this
validation it was the former 57-of-70 combined ledger.

- remediation-owned release/package evidence: PKG-06 and RELEASE-05;
- security: SEC-13;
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
