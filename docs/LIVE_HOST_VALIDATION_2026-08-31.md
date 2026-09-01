# Live-host validation — 2026-08-31

## Result

**Partial evidence only. LIVE-01 remains open.** This session safely validated the locally installed
Gator package and this Mac's current service posture. It also established that this Mac is not the
historical production Mac described by `PROD_OPS.md`; the historical public Gator route is still
active through a separate reachable host. This initial session made no administrative connection to
that host. A separately authorized, non-administrative follow-up is recorded in
[`PROD_HOST_VALIDATION_2026-08-31.md`](PROD_HOST_VALIDATION_2026-08-31.md).

The initial session was non-administrative and made no persistent service or account configuration
changes. Its HTTP, DNS, and Engine.IO probes could create transient sessions or fixed access-log
entries. The operator did not send messages, read message bodies, print credentials or private
endpoints, directly unlock a Keychain item, change settings, start or stop services, inject failures,
enroll zrok, or use an authenticated client capability.

A later owner-authorized maintenance drill on this Mac stopped and restarted Gator, created and
restored an owner-only stopped-state recovery copy, and transiently bootstrapped and removed one
GUI-domain launchd job. That follow-up is recorded below. The operator did not send a message, read
message content or a credential, change Gator configuration, use a phone or client, or contact the
historical production host. The operator did not inspect, export, or directly mutate a Keychain
value. The only configuration values queried or output were the non-secret setup and Auto Start
keys; whole-database integrity checks exposed no row values, only exact `ok` results or SQLite error
metadata.

## Evidence identity

- Local date/time: 2026-08-31, America/Denver.
- Mac: macOS 26.6.2 (25G83), ARM64.
- Repository: `d8d367a6e43bd7ae7991fbe4215d7ff413802c64`, clean `master`.
- Installed app: Gator 2.0.15, ARM64.
- Embedded source: `a1ee78ab64ff0e468803e27ad86f47efa7f44ac8`, `sourceDirty=false`.
- Embedded runtime: Node 24.19.0 and Electron 42.10.1.
- Package signature: strict deep verification passed, but the signature is ad hoc and has no Team ID.
  It is local-test evidence, not Developer ID, notarization, or production-release evidence.

## Packaged app and Messages access

| Check                              | Result                        | Sanitized observation                                                                                                                                                                                                                                                       |
| ---------------------------------- | ----------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Process and daemon                 | Pass                          | The installed app and its packaged daemon were running.                                                                                                                                                                                                                     |
| Unauthenticated local liveness     | Pass                          | `GET /api/v1/health` returned 200 and exact `{"ok":true}`. This proves responsiveness, not aggregate subsystem health.                                                                                                                                                      |
| Dashboard                          | Pass                          | `GET /` returned 200 HTML, 24,060 bytes.                                                                                                                                                                                                                                    |
| Ping                               | Pass; documentation corrected | `GET /api/v1/ping` returned the repository-tested success envelope with nested `pong: true`. This proves unauthenticated API reachability, not an authenticated operation. The former bare-pong runbook example was corrected after this audit.                             |
| Listener scope                     | Pass                          | Both Gator-owned TCP listeners were loopback-only. A request through this Mac's LAN interface was refused.                                                                                                                                                                  |
| Messages database access           | Partial pass                  | Apple's real `chat.db` is a non-symlink file and the packaged daemon had it open. No message content was queried.                                                                                                                                                           |
| Messages fallback                  | Not exercised                 | Messages.app and `/usr/bin/osascript` were present; no AppleScript send was attempted.                                                                                                                                                                                      |
| Retired Private API                | Pass                          | No retired Private API payload was packaged and no Gator/legacy helper was loaded into Messages.                                                                                                                                                                            |
| Log/state permissions              | Pass                          | Gator's log directory was `0700`; `bbd.log` was `0600`; fixed startup, Keychain-unavailable, Auto Start failure, and backend crash-loop marker counts were all zero.                                                                                                        |
| Keychain at direct launch          | Observed; access not proven   | App-internal Keychain I/O is required by the production startup path, and direct launch produced no blocking prompt or fixed secret-storage failure marker. The operator read no Keychain value; credential hydration and ACL behavior were not independently instrumented. |
| Manual GUI-domain launchd start    | Partial pass                  | A transient per-user job started the exact installed packaged app. No SecurityAgent window was visible during the bounded observation and no fixed Keychain/Auto Start failure marker appeared. Internal Keychain results were not independently instrumented.              |
| UI Auto Start / literal next login | Not proven                    | The packaged UI setting, visible saved/reconcile state, and an actual logout/login launch were not exercised. The transient manual bootstrap does not prove macOS next-login discovery, credential hydration, or ACL behavior.                                              |
| Time Machine scope                 | Observed                      | Both the Gator state and log roots reported excluded. Availability policy remains an owner decision.                                                                                                                                                                        |

## Post-audit local maintenance decision

After the owner authorized maintenance only on this Mac, a second read-only comparison established
that replacement would provide no benefit at that package-revalidation checkpoint:

- `/Applications/Gator.app` and the current unpacked local artifact have identical SHA-256 manifests
  for 470 regular files and identical targets for 14 symbolic links.
- The installed metadata records Gator 2.0.15, clean source commit
  `a1ee78ab64ff0e468803e27ad86f47efa7f44ac8`, ARM64, Node 24.19.0, and Electron 42.10.1. Subsequent
  local commits changed documentation and test evidence only; no packaged production file changed.
- The complete local package verifier passed the matching unpacked artifact, including the sealed
  native manifest, exact native payload inventory, ARM64 slices, Electron fuses, role-specific local
  entitlements, packaged UI, and absence of the retired Private API tree.
- Strict deep signature verification passed on the installed bundle. Messages was running with zero
  Gator, BlueBubbles, or Private API loaded-path matches.
- Both loopback listeners again returned 200 with exact `{"ok":true}`. The primary served the 24,060-
  byte dashboard while the API-only target returned 404 for `/`.

The available DMG is deliberately ad-hoc and is not eligible for the trusted production installer.
Because the installed bytes already match it, no reinstall, app or Messages restart, state backup or
restore, configuration change, or helper-unload action was performed at that checkpoint. The
separate historical production Mac was not contacted. The later stopped-state and transient
launchd drill below changed that current-Mac runtime history, but did not change the no-reinstall
decision. This strengthens partial SEC-13, PKG-06, and LIVE-01 evidence but does not provide
Developer ID/notarization, client/send, literal next-login, or production-host acceptance evidence.

## Owner-authorized stopped-state recovery and transient launchd drill

The owner authorized local maintenance on this Mac only. The historical production host was not
contacted. The drill began from clean repository commit
`c5780be4cd3e04c64d44b41eb1683a8266e0b20d`. Gator first quit through its bundle identity. Before
copying state, there were zero processes whose command began with the installed Gator bundle path,
zero open handles beneath the state root, and no `SingletonCookie`, `SingletonLock`,
`SingletonSocket`, or `rcs-refresh.sock` entry, including a broken symbolic link.

This installation contains eight SQLite databases: `config.db`, `rcs.db`,
`send-idempotency.db`, `scheduled-send-idempotency.db`, `Cookies`, `DIPS`, `SharedStorage`, and
`Trust Tokens`. An initial strictly read-only check returned SQLite error 14, `unable to open
database file`, for three stopped WAL-mode databases whose coordination files were absent. No
process or open handle contradicted the stopped-state gate. A controlled normal open with
`PRAGMA query_only=ON` then returned exact `ok` from `PRAGMA quick_check` for all eight databases
without changing their database-file hashes. It created zero-byte WAL files and owner-only SHM
coordination files for those three databases; they were retained and copied with the rest of the
state rather than being discarded.

The complete state root was copied with `ditto` into the owner-only recovery run at
`~/Library/Application Support/gator-recovery/pre-maintenance-20260901T053651Z`. The copy contained
78 regular files, no symbolic links, and all eight databases again returned exact `ok`. A restore
drill then moved the original state intact to `pre-restore-original-state`, copied the verified
backup into a fresh normal state path without merging, rechecked all eight databases, and confirmed
owner-only permissions plus the original effective setup-required/Auto-Start-`unset` state. Gator
reopened normally: both loopback listeners returned exact `{"ok":true}`, the primary served the
24,060-byte dashboard, and the API-only listener continued to refuse the SPA. After the later
launchd drill, the retained backup and preserved original still had matching 78-file SHA-256
manifests and all eight backup databases still returned exact `ok`.

Both retained recovery copies and their parent are mode `0700` and are encrypted at rest by
FileVault. The recovery root received a persistent Time Machine exclusion during the drill, and no
Time Machine destination is configured. Because both copies remain on this Mac's same internal
volume, they provide local rollback protection only, not disk-failure protection. Keep them for at
least 14 days after full validation and do not delete the last known-good copy until another
encrypted backup exists.

For the Auto Start seam, the current production `AutoStartService` implementation—unchanged from the
installed build's recorded source commit—created a transient `com.gator.server.plist` for the exact
installed executable. The file was a current-user-owned, regular, single-link `0644` plist with
exactly four keys: the expected label, the sole installed executable argument, `RunAtLoad=true`, and
`KeepAlive=false`. It had no environment or output/error-log keys and left no partial file.

After another clean quit, `launchctl bootstrap` loaded that exact job in the current GUI-user
domain. Within seven seconds, launchd reported the exact program running, the sole main Gator
process had launchd as its parent, and both loopback-only listeners returned exact health. The
primary dashboard and API-only refusal boundary were unchanged. The full Gator log and the bytes
added during the drill contained zero matches for 13 fixed vault/Keychain/Auto Start failure
markers; the startup-error log remained absent; no SecurityAgent window was visible at the bounded
post-launch observation; Messages had zero retired-helper loaded-path matches; and strict deep
verification by `codesign` still passed. Gator startup performs automatic Keychain availability and
data-key operations before serving health. Those operations were not independently instrumented, so
the absence of a visible prompt or failure marker does not prove credential hydration or ACL
behavior.

Effective Auto Start intent remained `unset`; no canonical or legacy Auto Start row was added.
Packaged boot reconciliation removed the transient plist while the already-loaded validation job
remained observable. Exact-label `launchctl bootout` then succeeded, the job and all packaged
processes stopped, and no plist or partial file remained. A normal direct launch restored healthy
service with no loaded validation job or Auto Start file.

This completes a stopped application-state backup/restore drill and proves that manual launchd
bootstrap in this GUI-user domain can run the installed packaged app. It does not prove a matching
binary-and-state rollback, cross-Mac/account restore, older-schema migration, locked or unavailable
Keychain behavior, instrumented credential hydration/ACL behavior, dashboard Auto Start
reconciliation, literal next-login discovery, watchdog recovery, client/message behavior, or the
historical host. Those limits keep LIVE-01, DOC-03, and SEC-15 open.

## Locked-Keychain preflight stopped at the ciphertext gate

On 2026-09-01, a read-only SEC-15 preflight validated the current-user login-Keychain path, confirmed
that Keychain Access was available for an owner-only native unlock without passing a password to the
agent, found no pre-existing `com.gator.server` launchd job or plist, and confirmed both dynamically
discovered loopback listeners returned HTTP 200 with exact `{"ok":true}`. No Keychain item or
configuration value was read.

The live `config.db` returned exact `ok` from a no-follow, read-only, query-only `PRAGMA quick_check`,
but contained zero `config.key='secrets'` rows and zero encrypted-envelope entries. Both retained
stopped-state recovery copies passed the same integrity check and had the same empty-vault result.
Consequently, this Mac has no ciphertext whose preservation a locked-Keychain packaged startup could
demonstrate. The drill stopped at that fail-closed gate: the Keychain was not locked, Gator was not
stopped, no launchd job or file was created, and the repository remained clean. Gator's primary
health route was rechecked afterward and remained exact success.

SEC-15 therefore remains open for a real packaged launchd run with a deliberately available,
nonempty encrypted-vault fixture. Do not silently manufacture a credential in the owner's live
configuration merely to satisfy the evidence requirement; a separately approved isolated-state
fixture or a future naturally configured test host is required.

## Metadata-only Send Later inventory

On 2026-09-01, a no-follow, read-only, query-only SQLite statement confirmed that this Mac's live
Messages `message` table has the `date`, `date_delivered`, `date_read`, `is_sent`, `schedule_state`,
and `schedule_type` columns. A second statement selected only distinct numeric combinations of
`schedule_type`, `schedule_state`, and `is_sent` where `schedule_type=2`; it returned no rows.
Boolean existence checks likewise returned `scheduled_present=0`, `pending_present=0`, and
`sent_present=0`. No message text, person, chat, identifier, date value, or row count was selected or
output, and no message was created, scheduled, changed, or sent.

The required columns are present, but this database currently supplies no real row from which to
observe a creation-to-send transition. Existing synthetic regressions remain deliberately defensive
about the unconfirmed sent-state and date behavior. LIVE-02 stays open until a real scheduled message
can be observed at creation and after delivery.

## Observed Send Later transition — 2026-09-01

A later owner-authorized run observed two intentionally scheduled harmless messages. There were two
because the Messages scheduling interface was confusing; both rows were independently followed so
neither was discarded as a duplicate. The report retains no message content, recipient, chat ID,
GUID, ROWID, or raw date value.

Both pending rows had `schedule_type=2`, `schedule_state=2`, raw `is_sent=1`, `is_finished=1`, and
`is_delivered=0`. A scheduled date was present; delivery and read dates were absent. Roughly 25 and
26 seconds later, respectively, each stable row identity independently changed only
`schedule_state` from 2 to 3. `schedule_type`, raw `is_sent`, `is_delivered`, and the scheduled date
were unchanged, and delivery/read dates remained absent at the immediate post-send observation.

This disproves raw `is_sent` as the pending/sent discriminator on this macOS version. The production
predicate now follows Apple's pending-list definition (`type=2`, state 1 or 2), and observed state 3
is named as sent. The live listener durably tracks pending ROWIDs so a state-only transition cannot
be hidden by equal dates or a restart; scheduled base dates no longer affect the ordinary message
watermark. Sync/query responses normalize wire `isSent=false` while pending so the existing client
badge contract remains meaningful.

The focused source/type verification passed: BBD type checking succeeded and 114/114 impacted tests
passed, including pending suppression, unchanged-date state 2→3 emission exactly once, equal-time
siblings across restart, bounded legacy-cursor migration, removed-row pruning at the registry cap,
partial/older-schema behavior, and serializer normalization. A legacy transition already below its
old scalar date watermark cannot be reconstructed without replaying all historical scheduled rows;
the bounded migration covers pending rows and confirmed-sent rows at/equal to that mark. Cancellation
and a possible separate base-date rewrite after an early Send Now were not exercised. They remain
explicit residuals outside LIVE-02's observed successful on-time-send acceptance criterion.

## Metadata-only group-event observation

On 2026-09-01, a no-follow, read-only, query-only SQLite statement inspected only the distinct
numeric `group_action_type` values for `item_type=3` in this Mac's live Messages database. It
returned `0`, `3`, and `4`. No message text, chat title, handle, GUID, timestamp, row count, or other
row value was selected or output; no conversation or group setting was changed. Value `3` is
therefore present on this Mac and value `5` was not present, but the metadata-only observation cannot
identify what `3` means.

The server deliberately keeps both `3` and `5` unnamed rather than assigning a speculative label,
and focused serialization coverage proves either raw numeric value survives for clients' generic
unknown-event handling. This is the dated unsuccessful-semantic observation allowed by LIVE-03's
completion rule; LIVE-03 is complete without sending or changing a real group conversation.

## Sensitive runtime permissions and backup exclusions

On 2026-09-01, metadata-only recursive checks covered the active Gator state root, effective log
root, and exact external `bluebubbles-helper/uploads/gator-server` staging child. All 30 state
directories, 78 state regular files, the log directory and its one regular file, and both staging
directories plus their one regular file had the expected current owner. Directories were `0700`;
regular files were single-link `0600`; and none of the checked directories or regular files had an
extended macOS ACL. The live state also contained one socket and three Electron Singleton symbolic
links, which were counted separately rather than misclassified as regular sensitive files.

The five production exclusion categories—state, effective logs, Find My keys, private temporary
storage, and the exact external Gator upload-staging child—were present as direct owner-only
directories and each returned Time Machine `Excluded`. No file content was read. An initial
noninteractive readability check as the unprivileged `nobody` account could not run because `sudo -n`
required a password. The owner later approved one native administrator prompt for a fixed follow-up
command. Running as the built-in `nobody` identity, it returned exact `PASS` results for state, logs,
and external staging only after both read and search/traversal access were denied for each independent
root. It listed and opened no child and changed no file; state-root denial also covers its Find My and
private-temporary descendants.

This supplies current-Mac packaged permission, ACL, different-UID, and backup-exclusion evidence: the
shipped application's bundled internal daemon was running while independent checks found all five
categories `Excluded`, and matching installed source wires that inventory into the daemon's awaited,
best-effort startup path. Sticky status does not prove which launch first applied it. The separate
standalone headless artifact is retired and therefore has no additional acceptance run. SEC-10
closed on 2026-09-01 after the owner explicitly accepted the recorded same-user SQLite pathname race.
The owner-only SQLite boundary still requires a canonical absolute path, current-owner `0700` parent,
current-owner single-link `0600` database family, no-follow preparation, and repeated identity checks
after open. The residual exists because SQLite accepts a pathname rather than the already-checked
descriptor; malicious code under the same UID could already access these owner-only artifacts.
Reopen this decision if Gator must defend against untrusted code running as its own macOS user.

The ordinary Electron preferences plist was also a current-user, single-link `0600` regular file
without an extended ACL, but Time Machine reported it as `Included`. Its contents were not inspected.
That plist is outside the source-defined sensitive or message-derived runtime inventory, so this
report does not claim that every Gator-owned preference or cache path is excluded.

## Local API and tunnel-target boundary

The second Gator listener was the daemon's loopback-only, ephemeral tunnel target. The port is
intentionally omitted from shared evidence.

| Route                                            | Primary listener | Tunnel target | Result                                                                                                     |
| ------------------------------------------------ | ---------------: | ------------: | ---------------------------------------------------------------------------------------------------------- |
| `/api/v1/health`                                 |              200 |           200 | Pass; exact minimal health body on both.                                                                   |
| `/api/v1/ping`                                   |              200 |           200 | Pass.                                                                                                      |
| Socket.IO Engine.IO 4 polling handshake          |              200 |           200 | Transport reachability only; no authenticated connection, room admission, or application event was proven. |
| Protected server information without credentials |              401 |           401 | Pass.                                                                                                      |
| `/` and `/index.html`                            |              200 |           404 | Pass; the tunnel target refuses the SPA.                                                                   |
| `/oauth/callback` without parameters             |              400 |           404 | Pass; the tunnel target refuses the callback route.                                                        |
| `/api/v1/openapi.json` without credentials       |              401 |           401 | Partial pass; no documentation bytes were returned, though an authenticated post-auth 404 was not proven.  |

The bundled zrok binary reported version 2.0.4, but no zrok process or zrok v2 enrollment profile was
present. The public zrok hop therefore remains untested. Enrollment would require an owner token and
would change local and external state; final proof also requires a genuinely external client.

## This Mac's host posture

These observations apply only to this Mac. They do not dispose of the separate historical
production host findings.

| Area                        | Result                                     | Sanitized observation / disposition needed                                                                                                                                                                                                                               |
| --------------------------- | ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| FileVault                   | Pass                                       | On.                                                                                                                                                                                                                                                                      |
| Gatekeeper                  | Pass                                       | Assessments enabled.                                                                                                                                                                                                                                                     |
| Authenticated root volume   | Pass                                       | Enabled.                                                                                                                                                                                                                                                                 |
| System Integrity Protection | Finding                                    | Disabled. Re-enable or record an explicit owner acceptance after confirming no supported feature depends on it.                                                                                                                                                          |
| macOS application firewall  | Finding                                    | Disabled; stealth and block-all were also off, and signed-software auto-allow policy was enabled. Enable/harden or explicitly accept.                                                                                                                                    |
| SSH                         | Current-state pass, dormant policy unknown | No TCP/22 listener was present. `systemsetup` required administrator access and `sshd -T` could not evaluate because no host keys were available, so the policy that would apply after enabling Remote Login is unverified.                                              |
| Chrome Remote Desktop       | Finding                                    | Three host processes and its LaunchAgent were active. The current account retains a read ACL on its root-owned configuration. Accessibility and Screen Capture grants were allowed; the Remote Desktop TCC row was denied. Remove/re-enroll/harden or explicitly accept. |
| Tailscale                   | Inactive                                   | Backend stopped, no local peer inventory, no advertised routes, and no exit node in use. `ShieldsUp` was false in inactive preferences. Peer staleness must be checked in the tailnet control plane before re-enabling.                                                  |
| Caddy on this Mac           | Pass                                       | No local Caddy job, process, or listeners on 80, 443, or 2019.                                                                                                                                                                                                           |
| AirPlay / Continuity        | Finding                                    | Ports 5000 and 7000 and both observed `rapportd` listeners were wildcard-bound. Disable unused sharing/continuity services or explicitly accept the LAN surface.                                                                                                         |
| Docker                      | Finding                                    | Docker Desktop and `dockerd` were not running, but the currently idle root `vmnetd` helper was active and its documented socket was mode `0666`. Remove it if it is not needed or explicitly accept.                                                                     |
| Plex / Immich on this Mac   | Current-state pass                         | No matching process and no listener on 32400 or 2283.                                                                                                                                                                                                                    |
| Gator bundle ownership      | Local-test boundary                        | `/Applications/Gator.app` is owned by and writable by the current user. Combined with its ad-hoc signature, it must not be treated as the production-signed/immutable install required by REL-02.                                                                        |

One unsupported firewall query printed the tool's usage text because macOS has no
`--getallowsignedapp` getter. The supported `--getallowsigned` query had already reported both
signed-software allowances; no alternative mutation was attempted.

## Separate historical production-host boundary

Read-only comparison proved that this Mac does not own the historical LAN address recorded in
`PROD_OPS.md`. The separate historical host responded on the LAN, while its documented backend port
did not accept a direct LAN connection. The probe alone does not prove why that port was unavailable.

The historical public hostname still has one A record. One randomly named sibling resolved to the
same record, showing wildcard-like behavior for that sample, and the record matched the connection's
current public origin. Unauthenticated public probes returned:

- HTTP root: 308; HTTPS root: 200 HTML;
- health: 200 with `ok: true` and `degraded: false`;
- ping: 200 with nested `pong: true`;
- Socket.IO Engine.IO 4 handshake: 200;
- OAuth callback: 200 HTML, a finding because it was not refused;
- admin status without credentials: 401; and
- OpenAPI document: 404.

The public OAuth callback path returned the same HTML size and content type as the public landing
page. No response body other than the two fixed health booleans and structural JSON keys was retained
or printed. These results show that the historical origin/wildcard DNS and public reverse-proxy path
remain active; they do not prove which software revision is deployed. The separately authorized
production-host session is recorded in the report linked above. Controlled hardening, deployment,
and external-client tests remain outstanding.

## Commands and sanitization

Representative commands are listed with private values replaced by descriptive variables:

```bash
codesign --verify --deep --strict /Applications/Gator.app
curl --max-time 5 http://127.0.0.1:1234/api/v1/health
lsof -nP -a -c Gator -iTCP -sTCP:LISTEN
launchctl print "gui/$(id -u)/com.gator.server"
launchctl print "gui/$(id -u)/com.gator.watchdog"
sqlite3 <each-stopped-database-copy> 'PRAGMA query_only=ON; PRAGMA quick_check;'
ditto <stopped-whole-state-root> <owner-only-recovery-copy>
launchctl bootstrap "gui/$(id -u)" <transient-per-user-plist>
launchctl bootout "gui/$(id -u)/com.gator.server"
sqlite3 -nofollow -readonly <Messages-database-path> \
  'PRAGMA query_only=ON; SELECT DISTINCT group_action_type FROM message WHERE item_type=3;'
stat <Messages-database-path>          # metadata only
lsof <Messages-database-path>          # open-file ownership only
rg -c <fixed-failure-marker> <owner-only-Gator-logs>
tmutil isexcluded <Gator-state-or-log-root>
csrutil status
fdesetup status
spctl --status
socketfilterfw --getglobalstate
launchctl print system/com.docker.vmnetd
tailscale status --json | jq <booleans-and-counts-only>
dig +short A "$HISTORICAL_HOST_FROM_PROD_OPS"
curl --output /dev/null --write-out <status-type-size-only> \
  "https://$HISTORICAL_HOST_FROM_PROD_OPS/<safe-route>"
```

No broad log, process environment, Keychain dump, Gator configuration database, message row,
peer/device name, private address, token, password, or private hostname is included in this report.

## Tracked follow-ups

1. **Resolved after this audit:** the operator runbook now records the exact `/api/v1/ping` success
   envelope, and a focused documentation test prevents the old bare-pong example from returning.
2. Obtain owner decisions for SIP, firewall, Chrome Remote Desktop, AirPlay/Continuity, the currently
   idle Docker helper, inactive Tailscale policy, and local-test bundle ownership.
3. Replace the historical production Mac's unproven development-signed build, retire its loaded
   Private API helper, and resolve the Caddy, DNS, SSH/FDA, remote-desktop, Tailscale, sharing,
   firewall, Docker, log, and backup findings recorded in the linked report.
4. The transient manual-bootstrap/bootout drill is complete. Still enable Auto Start through the
   packaged UI, verify its visible saved/reconcile status, perform a literal next-login launch, and
   exercise a credential-backed operation while monitoring for a blocking ACL prompt. A watchdog
   drill is required only if the owner adopts an external watchdog.
5. With test clients and synthetic content, prove exactly-once socket/webhook/push fanout and bounded
   `chat.db`/helper failure recovery without recording private message content.
6. If zrok is intended, enroll it with the owner and validate the public hop from an external client;
   otherwise record zrok as deliberately disabled for this deployment.

Until those follow-ups have dated evidence, LIVE-01 and DOC-03 remain unchecked.
