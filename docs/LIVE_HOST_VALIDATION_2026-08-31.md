# Live-host validation — 2026-08-31

## Result

**Partial evidence only. LIVE-01 remains open.** This session safely validated the locally installed
Gator package and this Mac's current service posture. It also established that this Mac is not the
historical production Mac described by `PROD_OPS.md`; the historical public Gator route is still
active through a separate reachable host. This initial session made no administrative connection to
that host. A separately authorized, non-administrative follow-up is recorded in
[`PROD_HOST_VALIDATION_2026-08-31.md`](PROD_HOST_VALIDATION_2026-08-31.md).

The session was non-administrative and made no persistent service or account configuration changes.
Its HTTP, DNS, and Engine.IO probes could create transient sessions or fixed access-log entries. It
did not send messages, read message bodies, print credentials or private endpoints, unlock Keychain
items, change settings, start or stop services, inject failures, enroll zrok, or use an authenticated
client capability.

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

| Check                          | Result                        | Sanitized observation                                                                                                                                                                                                                           |
| ------------------------------ | ----------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Process and daemon             | Pass                          | The installed app and its packaged daemon were running.                                                                                                                                                                                         |
| Unauthenticated local liveness | Pass                          | `GET /api/v1/health` returned 200 and exact `{"ok":true}`. This proves responsiveness, not aggregate subsystem health.                                                                                                                          |
| Dashboard                      | Pass                          | `GET /` returned 200 HTML, 24,060 bytes.                                                                                                                                                                                                        |
| Ping                           | Pass; documentation corrected | `GET /api/v1/ping` returned the repository-tested success envelope with nested `pong: true`. This proves unauthenticated API reachability, not an authenticated operation. The former bare-pong runbook example was corrected after this audit. |
| Listener scope                 | Pass                          | Both Gator-owned TCP listeners were loopback-only. A request through this Mac's LAN interface was refused.                                                                                                                                      |
| Messages database access       | Partial pass                  | Apple's real `chat.db` is a non-symlink file and the packaged daemon had it open. No message content was queried.                                                                                                                               |
| Messages fallback              | Not exercised                 | Messages.app and `/usr/bin/osascript` were present; no AppleScript send was attempted.                                                                                                                                                          |
| Retired Private API            | Pass                          | No retired Private API payload was packaged and no Gator/legacy helper was loaded into Messages.                                                                                                                                                |
| Log/state permissions          | Pass                          | Gator's log directory was `0700`; `bbd.log` was `0600`; fixed startup, Keychain-unavailable, Auto Start failure, and backend crash-loop marker counts were all zero.                                                                            |
| Keychain at direct launch      | Observed; access not proven   | The direct packaged launch was responsive and produced no fixed secret-storage failure marker, but no Keychain operation or value was attempted.                                                                                                |
| Keychain under Auto Start      | Not proven                    | No `com.gator.server` LaunchAgent file or loaded job exists, so next-login/launchd behavior cannot be claimed.                                                                                                                                  |
| Time Machine scope             | Observed                      | Both the Gator state and log roots reported excluded. Availability policy remains an owner decision.                                                                                                                                            |

## Post-audit local maintenance decision

After the owner authorized maintenance only on this Mac, a second read-only comparison established
that replacement would provide no benefit:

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
restore, configuration change, or helper-unload action was performed. The separate historical
production Mac was not contacted. This strengthens partial SEC-13, PKG-06, and LIVE-01 evidence but
does not provide Developer ID/notarization, client/send, Keychain/Auto Start, or production-host
acceptance evidence.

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
4. Inventory any owner-named watchdog, then, in a maintenance window, enable and verify Gator Auto
   Start, observe a next-login Keychain launch, and run a bounded recovery drill if a watchdog is
   required.
5. With test clients and synthetic content, prove exactly-once socket/webhook/push fanout and bounded
   `chat.db`/helper failure recovery without recording private message content.
6. If zrok is intended, enroll it with the owner and validate the public hop from an external client;
   otherwise record zrok as deliberately disabled for this deployment.

Until those follow-ups have dated evidence, LIVE-01 and DOC-03 remain unchecked.
