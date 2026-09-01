# Historical production-host validation — 2026-08-31

> Owner operational evidence. Although identifiers and secrets are omitted, this report describes
> live security posture and should not be published without a fresh disclosure review.

## Result

**Partial evidence only. LIVE-01 remains open.** An explicitly authorized, unprivileged SSH
session inspected the historical production Mac with its existing host trust and key. The session
did not use `sudo`, read message rows, Gator configuration-database rows, or credential values, invoke
Keychain, print private endpoints, change settings, restart a process, inject a failure, or send a
message. HTTP, DNS, Engine.IO, and one no-credential SSH-method probe could create transient sessions
or fixed access or authentication log entries.

The most important finding is a version collision: the production app reports Gator 2.0.15, but it
is not the current remediated 2.0.15 package. Its source commit cannot be established, and the retired
Private API helper remains packaged and actively loaded into Messages. Replacing this deployment is
the highest-priority follow-up.

## Host and artifact identity

- Host: macOS 26.6.2 (25G83), ARM64.
- Installed app: Gator 2.0.15, ARM64.
- Strict deep code-signature verification: passed.
- Signature class: Apple Development, with hardened runtime and a timestamp. It is not Developer ID
  or notarized production-release evidence.
- Build metadata: absent. The source commit and clean/dirty build state cannot be proven.
- Ownership: the app is owned by and writable by the login user and has no immutable flag.
- Main executable SHA-256:
  `642392c7cf2cb120ac6b56f6b27afb92f3c761d8649ebcbc2c53c03f3d5d565d`.
- Generic helper SHA-256:
  `3c62a8393e8cd121e8eea30e584885fbd35665c3a4e5d4b7858bb49649700d8c`.

The running main and daemon paths match those installed executables. Both had been running since
August 19. A valid development signature proves byte integrity against that signature; it does not
supply the missing source provenance or production trust policy.

## Gator runtime and Messages

- The daemon owns two TCP listeners. Both are loopback-only; neither is directly exposed on a LAN or
  public interface.
- Both listeners returned 200 JSON liveness with top-level `ok: true` and `degraded: false`.
- The response also contains `uptimeMs`. That differs from the current strict `{"ok":true}` contract
  and independently demonstrates that the deployed revision is older or otherwise different.
- The primary listener served its private SPA, ping, OAuth callback, and Engine.IO transport endpoint;
  its protected admin boundary returned 401.
- The API-only tunnel target served ping and the Engine.IO transport endpoint while returning 404
  for the SPA, OAuth callback, and OpenAPI path.
- The Engine.IO result proves transport reachability only. No authenticated Socket.IO admission,
  room membership, application event, or aggregate subsystem health was exercised.
- Apple's real `chat.db` is a regular non-symlink file and was open by the packaged daemon. Only file
  metadata and descriptor ownership were checked; no row or message body was queried.

## Retired Private API helper — critical deployment finding

- The packaged Private API resource directory still exists with eight files, including three
  dynamic libraries.
- Messages currently has one exact legacy Gator helper loaded from the installed package.
- That loaded helper is a signed universal x86_64/arm64e library.
- Loaded helper SHA-256:
  `fc0a8e9860207a6710bd1858a1844f1ef5c4ba4fc2a82b85b42c42db0b26d659`.
- Gator currently has allowed Full Disk Access, Accessibility, and Apple Events entries in macOS's
  privacy database.

This directly conflicts with the current package policy, which excludes and retires the opaque
Private API helper. Removing files alone would not unload the copy already present in Messages; a
reviewed upgrade and process/reboot sequence is required.

## Auto Start, watchdog, logs, and Keychain evidence

- The built-in `com.gator.server` Auto Start file and job are absent.
- A separate historical watchdog LaunchAgent is present and loaded. It runs every 30 seconds,
  reports last exit code 0, and was between scheduled runs during inspection.
- Its plist is a regular user-owned `0644` file. Its script is a regular non-symlink `0755` file.
- Watchdog plist SHA-256:
  `37e66183af376c4783296f9db1a6ad9615463b8b50a6837a908f0c71756daa09`.
- Watchdog script SHA-256:
  `7ca315bc67a7e4b7b4f9396b3488c479b52569a922ff27b9e678fa06642b910a`.
- The script has a finite curl deadline and three-failure threshold, but it also contains broad
  `pkill`, `lsof`, `xargs`, TERM/KILL, and `kill -9` paths. Those violate the current runbook's exact
  process-ownership and safe kill-scope policy.
- Its `0644` log, last modified July 27, records historical fixed counts of five failed probes, one
  restart, and eight relaunches. No log line was printed, and no failure was injected during this
  session.
- The Gator log directory is owner-only `0700`, but the current daemon log and retained startup-error
  log are `0644` rather than the required `0600`.
- The startup-error log is a small July 8 record. Its contents were not read, so the old failure is
  unidentified.
- Fixed marker counts were zero for secret-store/Keychain unavailability, Auto Start failure,
  backend crash loops, Full Disk Access failures, and permission errors.

Zero markers and a live daemon do not prove Keychain access. No Keychain operation was invoked, and
the missing built-in Auto Start job prevents a next-login launchd-context claim.

## Public and proxy boundary

- Caddy owns the all-address listeners on standard HTTP and HTTPS ports and terminates TLS. Gator itself
  accepts plain HTTP only on loopback.
- Caddy's LaunchAgent is loaded. A non-printing RFC1918 address classifier found six reverse-proxy
  upstreams: five loopback and one private-LAN target.
- The public Gator hostname serves API liveness/ping and an Engine.IO transport handshake.
- Its root serves a separate landing page, not Gator's private SPA.
- An in-memory SHA-256 equality check, which printed neither hash nor body, showed that the public
  OAuth callback returned the exact landing-page bytes. The private primary OAuth callback differs.
  This demonstrates that Caddy does not forward that sampled public callback to Gator, even though it
  returns a 200 landing page rather than an explicit 404.
- The public OpenAPI path returned 404. Unauthenticated admin status returned 401.
- The API-only internal tunnel target independently returned 404 for SPA, OAuth, and OpenAPI paths.
- No zrok process was found system-wide, and no standard v1 or v2 profile was found for the Gator
  login user. This deployment actively uses Caddy, not zrok, so the plan's live-zrok clause is
  unproven unless the owner decides to adopt zrok.
- Caddy's loopback admin API remains enabled and returned unauthenticated 200 JSON for its config
  route. The body was streamed into structural checks and never printed.
- The same structural classifier found one private-LAN media upstream and one currently unavailable
  local media upstream.
  Public probes showed the media server root enforcing its own 401, its identity endpoint returning
  200, and the unavailable photo route returning 502.
- Origin-like DNS remains public. One random sibling resolved to the same current public origin,
  demonstrating wildcard-like behavior for that sample.

The Caddy config and environment files are `0600`, and its log directory is `0700`. Of 13 current or
retained log files, two are `0644`. Fixed-value-free scanning found 27 query-credential parameter
markers in plain logs and 59 in compressed logs. The values were never printed or retained. Those
markers may contain retired credentials, but they must be treated as potentially valid until the
owner proves rotation and completes the reviewed purge sequence.

## Host security posture

### Controls that passed

- FileVault is on.
- Gatekeeper assessments are enabled.
- The authenticated root volume is enabled.
- The macOS application firewall is enabled.
- No Docker application runtime, Plex process, or Immich process is running locally.

### Findings requiring hardening or explicit owner acceptance

- System Integrity Protection is disabled.
- SSH offered `publickey,password,keyboard-interactive`. The LAN key connection succeeded, proving a
  LAN listener, and two address-specific SSH listeners were observed. No explicit password, keyboard,
  root-login, attempt-limit, login-grace, allowed-user, or listen-address hardening directive was
  readable beyond `UsePAM yes`.
- The SSH wrapper retains allowed Full Disk Access, so a successful SSH login is configured to inherit
  access to macOS-protected user data. No protected user file was opened to retest that permission.
- Chrome Remote Desktop is running with three host processes. Its root-owned configuration retains a
  read ACL for the Gator login user, and Accessibility, Screen Capture, and Remote Desktop are all
  allowed.
- Tailscale is running and online with `ShieldsUp=false`. Three peers were visible by count only; two
  were offline, and one had been offline for approximately 54 days. Two default routes are advertised,
  including exit-node routes, although this Mac was not using another exit node.
- AirPlay endpoints on both standard ports accepted LAN connections and returned 403. AirPlay and
  Continuity listeners were bound to two non-loopback addresses.
- The firewall has stealth and block-all off, automatically allows signed software, and retains 20
  application exceptions. Exact legacy exceptions for Python, Ruby, SMB, and Gator are present.
- Docker Desktop and `dockerd` are inactive, but the root `vmnetd` helper remains loaded. Its Unix
  socket is mode `0666`.
- Caddy still exposes the public Gator/media routes and keeps its unauthenticated admin API on
  loopback. The currently unavailable photo proxy remains configured.
- No Time Machine destination is configured. Gator state is excluded, and no common third-party
  backup agent was running. This is an availability risk. Caddy would be included if a Time Machine
  destination were later added, so its credential material must be handled before enabling backup.
- The Gator application remains user-writable and carries development rather than production trust.

## LIVE-01 acceptance result

LIVE-01 remains open. The session supplied valuable real-host evidence, but it did not satisfy these
required seams:

1. Exact-once iMessage socket/webhook/push fanout was not exercised with synthetic test traffic.
2. Transient `chat.db` and helper failure/recovery was not injected.
3. Keychain access under the supported packaged Auto Start path was not exercised.
4. The installed watchdog violates the current containment policy and was not failure-tested against
   the current artifact during this session.
5. The deployed artifact has no source provenance, is user-writable/development-signed, and actively
   loads retired Private API code.
6. Public zrok behavior is unavailable; Caddy is the active public transport, and the owner has not
   yet dispositioned the zrok clause as not applicable.
7. The historical SSH/FDA, remote desktop, Tailscale, Caddy, sharing, firewall, Docker, DNS, log, and
   backup findings remain unhardened and have no dated owner acceptance.

## Tracked follow-ups

1. During a reviewed maintenance window, preserve a stopped-state backup and the existing app, then
   replace the deployed package with a provenance-bearing remediated build. Restart/unload Messages
   through the approved sequence and verify zero packaged or loaded Private API helpers.
2. Prefer a Developer ID-signed, notarized, immutable production package. If the current ad-hoc local
   build is used for urgent containment, explicitly record that REL-02 remains open.
3. After confirming the retired helper is gone, re-enable System Integrity Protection through the
   supported macOS recovery/reboot process.
4. Replace or disable the historical watchdog before any failure drill; make every retained log
   owner-only.
5. Disable SSH password/keyboard-interactive authentication, limit listening scope, and review the
   inherited Full Disk Access grant without risking lockout.
6. Remove or re-enroll Chrome Remote Desktop, enable Tailscale ShieldsUp, remove stale peers and
   unneeded exit routes, and disable unused AirPlay/Continuity and Docker helpers—or record explicit
   owner acceptance with rationale.
7. Rotate any potentially exposed credentials before purging Caddy logs; retire the obsolete Caddy
   admin/media routes and narrow public DNS to deliberate names. Decide whether to adopt/test zrok or
   formally disposition the live-zrok clause as not applicable because Caddy is the selected ingress.
8. Establish an encrypted backup policy, then run the remaining synthetic delivery, Keychain/Auto
   Start, and bounded recovery drills.

## Sanitized command form

```bash
ssh -T -o BatchMode=yes -o ConnectTimeout=5 \
  -o StrictHostKeyChecking=yes -o LogLevel=ERROR \
  "$HISTORICAL_HOST" '<read-only command>'

codesign --verify --deep --strict <installed-app>
plutil -extract <single-safe-key> raw -o - <exact-plist>
launchctl print <exact-job-label>
ps <selected-command-and-time-metadata-only>
lsof <filtered-listener-or-open-file-metadata-only>
curl --max-time 6 --output /dev/null --write-out <status-type-size> <safe-route>
sqlite3 -readonly <TCC-database> <exact-client-and-service-query>
grep -a -c <fixed-marker> <exact-known-log>
tailscale status --json | jq <booleans-counts-and-age-buckets-only>
tmutil destinationinfo | <destination-count-only>
```

No message row, Gator configuration-database row, credential, Keychain value, private address,
hostname, domain, peer or device name, PID, account email, process argument, environment, config body,
or log line is included in this report. Exact, allowlisted TCC metadata rows and Caddy configuration
structure were inspected without printing private values.
