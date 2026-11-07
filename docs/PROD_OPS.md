# Gator prod ops runbook

> **Historical, host-specific record:** this file preserves operational history for one deployment.
> It is not the generic or current release procedure, and its embedded addresses, paths, and commands
> must not be copied to another host without review. Use
> [OPERATOR_RUNBOOK.md](OPERATOR_RUNBOOK.md) for the repository-controlled install, recovery,
> containment, log-handling, and release boundaries.

Operational notes for the production Gator host. Section 0 is this host's current deploy routine
for local builds. The other notes cover the reopen watchdog, Caddy access logging, the public
landing page, and the Firefox restart job. These live **on the prod Mac**, not in the app build,
so they survive app reinstalls and are managed here.

**Prod host:** `bubbles@192.168.1.11` (home LAN) or `bubbles@100.88.163.43` (Tailscale —
tailnet name `bubbless-macbook-pro`, reachable from anywhere). Use the Tailscale address when
you're off the home network. First connect to a new address may need
`ssh -o StrictHostKeyChecking=accept-new`.

> **Backend port:** `localhost:1235`, **verified on this host 2026-07-17** (`lsof` shows the
> daemon LISTENing plain-HTTP on 1235 and `/api/v1/ping` answers there; nothing on 1234). Note
> this is a per-host _setting_, not the code default — a fresh install defaults `socketPort` to
> **1234** (1235 is the default TLS port in `configSchema.ts`); this prod host is configured to 1235.

---

## 0. Deploy a new build

**Why it exists:** production runs local builds by the owner's choice. Starting with 2.0.19 they
are signed with the owner's Apple Development certificate through the `local-apple-development`
signing profile (`npm run package:local-signed`); earlier builds were ad-hoc (signed without a
certificate). An ad-hoc app is known to macOS only by a hash of its exact code, so to macOS's
privacy checks every deploy looked like a new app, and a grant such as Contacts could not carry
over (Full Disk Access and message sending kept working anyway, for reasons not yet understood; see
step 10). A certificate-signed app keeps the same identity from build to build, so a grant made
once keeps working after later deploys. These builds are not notarized, and the trusted installer in
[OPERATOR_RUNBOOK.md](OPERATOR_RUNBOOK.md#install-upgrade-and-rollback-boundary) refuses them: it
is only for notarized Developer ID releases and must never be given a local build, so it does not
apply here. The deployed app is also not one of the two `npm run build:equivalence` builds; that
repeatability proof covers only the ad-hoc path. This routine installed 2.0.16 on 2026-10-10 with
about 1 min 50 s offline. The scripts are the ones used then, except that the version is now an
argument and a few added checks, including the signing checks in step 8, have so far run only in
tests. Deploy only with the owner's go-ahead.

Four small scripts do the work on the production Mac: [stop.sh](ops/deploy/stop.sh),
[swap.sh](ops/deploy/swap.sh), [verify.sh](ops/deploy/verify.sh) and
[rollback.sh](ops/deploy/rollback.sh). Run them with `bash`. stop.sh, swap.sh and rollback.sh check
first and print a `refusing:` line instead of acting when something is wrong; verify.sh only reads.

Run the command blocks below in bash too: type `bash` first in each Terminal window or ssh session,
on both Macs. In zsh, the macOS default shell, a pasted `# note` is not a comment: its words are
passed to the command.

**1. Build (build Mac, at its own screen).** Use a checkout of master at the release commit (the
commit that sets the new version in the `package.json` files, like `2f89cfbe` for 2.0.16), with no
local changes and its dependencies installed (the install lines of the
[release checklist](OPERATOR_RUNBOOK.md#release-verification-checklist)). Run those install lines
again after any pull that changes `package-lock.json`: `npm ci` starts from an empty
`node_modules`, while an older install can keep a package copy the new lockfile removed (such as
the Zod 3 copies under `packages/bbd/node_modules`), and the build would bundle that old copy.
Put Node 24.19.0 and npm 11.19.0 first on `PATH`, then check:

```bash
VERSION="$(node -p 'require("./package.json").version')"
COMMIT="$(git rev-parse HEAD)"
git status --porcelain
node --version; npm --version
security find-identity -v -p codesigning | grep -c 250D123DD98D8292B2CB88D9224F9CF88496494D
```

`git status --porcelain` must print nothing, and the versions must be `v24.19.0` and `11.19.0`. The
last line checks that the owner's Apple Development certificate is in this Mac's keychain and valid:

- `1`: go on.
- `0`: run `security find-identity -p codesigning | grep 250D123D`. Without `-v`, it also lists an
  identity that is not valid, with the reason in brackets. Then:
    - if it shows the SHA-1 with `CSSMERR_TP_CERT_EXPIRED`, the certificate has expired (this one
      expires on 2027-07-02): make a new one as in the last item below;
    - if it shows the SHA-1 with another reason, such as `CSSMERR_TP_NOT_TRUSTED`, the key is there
      but its certificate chain is broken. Do not create a new certificate; the usual fix is Apple's
      "Worldwide Developer Relations - G3" intermediate certificate from
      apple.com/certificateauthority;
    - if it shows no SHA-1, the key is not on this Mac. Make a new Apple Development certificate in
      Xcode (Settings → Accounts → Manage Certificates), use its SHA-1 wherever this routine says
      `250D…`, and follow
      [Signing credential rotation](OPERATOR_RUNBOOK.md#signing-credential-rotation-and-legacy-cleanup).

Then build. Before you start:

- Build on the build Mac itself, in its logged-in desktop session (Terminal, or an agent session
  running on that Mac).
- Never build over SSH: there the login keychain is locked and codesign fails with
  `errSecInternalComponent`.
- Keep the lid open and the charger in, and stay at the Mac until the build ends; it takes about
  3 minutes.
- `caffeinate -i` keeps the Mac from idle-sleeping while the build runs, because sleep would cut
  the network during Apple's timestamp requests and may lock the keychain.
- `GATOR_SIGN_ID` is the certificate's SHA-1 fingerprint in capital letters with no spaces. It is
  public (every signed Gator carries it); set it on the build line as shown and never `export` it.

The first line downloads Electron itself (needed once per checkout).

```bash
node node_modules/electron/install.js
export SOURCE_DATE_EPOCH="$(git log -1 --format=%ct "$COMMIT")"
GATOR_SIGN_ID=250D123DD98D8292B2CB88D9224F9CF88496494D caffeinate -i npm run package:local-signed
```

The last step of `package:local-signed` checks the packaged app against this exact certificate and
Team ID, and ends with `verified packaged app: …/Gator.app`. If the build was cut off or the Mac
slept, run the build line again before using anything in `releases/`. Never deploy a
`package:smoke` build: it is ad-hoc, so it would lose any grant made for the signed build (the one
exception is the emergency path in step 8).

codesign uses the certificate's private key for every signed file, about 280 to 300 times per
build, so macOS may ask for it. Read each dialog's title before you click:

- **"codesign wants to sign using key … in your keychain":** type the Mac's login password and click
  **Always Allow**. Expect at most one such dialog at the first signed build, and none after that;
  the first signed builds, on 2026-10-13, showed none.
  If the same dialog comes back during the build, "Allow" was clicked instead: press Ctrl-C, run
  the build line again, and choose Always Allow.
- **A dialog that names the `gator-signing` keychain** (the retired self-signed identity): click
  **Cancel**. Never type its old password.
- **Any other dialog:** do not click anything. Take a photo and ask.

Clicking Deny only makes the build fail. Every certificate-signed file also gets a secure timestamp
from Apple's timestamp service, so the build needs the internet. When that service fails, the build
prints `Apple's timestamp service failed (attempt N of 3); signing again in 5 s` and starts the
signing pass again by itself, for at most 3 attempts in all. If it still ends with
`The timestamp service is not available.`, wait a few minutes and run the build line again. Other
failures:

- `local-apple-development requires GATOR_SIGN_ID …`: the SHA-1 on the build line is wrong, in
  lower case, or has spaces. Fix the build line.
- `… electron-builder did not find GATOR_SIGN_ID …`: read codesign's own message above it first. If
  there is none, no valid identity matched and nothing was signed: run the identity check above
  again.
- `errSecInternalComponent`: the keychain is locked, or the build ran over SSH or in a sandbox. Run
  it again in the desktop session, with the Mac unlocked.
- `the packaged daemon does not list the packaged Messages helper digest …`: the build
  re-signed the Messages helper into bytes the server does not know yet (for example after a
  macOS update changed codesign), so the restored iMessage features would stay off. The earlier
  checks already proved the helper's code is the reviewed build. Add the digest from the message
  to `FP006_MESSAGES_HELPER_SHA256S` in `packages/bbd/src/private-api/IMessageRestoredFeatures.ts`,
  commit, and build again.

**2. Check the build (build Mac).**

```bash
APP=packages/server/releases/mac-arm64/Gator.app
cat "$APP/Contents/Resources/gator-build-metadata.json"
codesign --verify --deep --strict "$APP" && echo "signature ok"
codesign -d --verbose=4 "$APP" 2>&1 | grep -E '^(Authority=Apple Development|TeamIdentifier|Timestamp)'
codesign --verify -R='identifier "com.gator.server" and anchor apple generic and certificate leaf[subject.OU] = "L7FS2LN3TW"' "$APP" && echo "owner team ok"
codesign -d -r- "$APP" 2>/dev/null | diff "$HOME/gator-signing-requirement.txt" - && echo "same requirement"
```

The metadata must show the new version, the commit in `$COMMIT` and `"sourceDirty": false`. The
signing lines must show `Authority=Apple Development: … (85Z9TE23F3)`, `TeamIdentifier=L7FS2LN3TW`
and a `Timestamp=` line, then `owner team ok` and `same requirement`. The last line compares the
app's designated requirement, the rule macOS stores with each privacy grant, with the copy saved in
`$HOME/gator-signing-requirement.txt`. If `diff` shows anything, stop: macOS would treat this build
as a different app. swap.sh also refuses such a build in step 8, but only while a certificate-signed
build is installed. At the first signed deploy, and after a rollback or an emergency deploy to an
ad-hoc build, this `diff` is the only check.

That reference file stays on the build Mac (step 13 never deletes it). It is made once, at the
first signed build, when the `diff` line cannot work yet:

- After the first build, save its line with
  `codesign -d -r- "$APP" 2>/dev/null > "$HOME/gator-dr-build1.txt"`.
- Run the step 1 build line again, and check that
  `codesign -d -r- "$APP" 2>/dev/null | diff "$HOME/gator-dr-build1.txt" -` prints nothing.
- Save the reference with
  `codesign -d -r- "$APP" 2>/dev/null > "$HOME/gator-signing-requirement.txt"`.

Expect a line of this form, where `<name>` is the certificate's name: a person's name, or the Apple
ID email address the certificate was made with.

```text
designated => identifier "com.gator.server" and anchor apple generic and certificate leaf[subject.CN] = "Apple Development: <name> (85Z9TE23F3)" and certificate 1[field.1.2.840.113635.100.6.2.1] /* exists */
```

An ad-hoc build prints `# designated => cdhash H"…"` instead; never deploy one, except through the
emergency path in step 8.

After an intended change of the requirement (step 8), once the new build is installed, save its
line over the old reference with the "Save the reference" command above, so that later `diff`
lines compare with the new requirement. Never overwrite the file just to make a failing `diff`
pass.

Also make sure the build holds this release's daemon: the first line below counts the version stamp
that every daemon build carries and must not print 0. The daemon can change even when
`packages/bbd/src` does not, because bbd bundles code from `packages/admin-contract` and
`packages/protocol`. It bundles only the code bbd uses: no types, and no dashboard-only code such as
`createAdminContractClient` in `client.ts`, so a string or name from those prints 0 even in a good
build. So if
`git diff production/<last deploy>.."$COMMIT" -- packages/bbd/src packages/admin-contract/src packages/protocol/src`
is not empty (`git tag -l 'production/*'` lists the deploy tags), also pick a quoted string from code
bbd uses, best from `packages/bbd/src` (the diff lists the other two folders first), such as a new log
message, and count it the same way. Some releases add no new quoted string (a pure removal or a
refactor). Then count a distinctive name that the diff adds or removes, such as a function name or a
module's file name (`grep -F` also counts a name inside longer names): an added one must not print 0,
and a removed one must print 0 unless other code still uses that name. An empty diff, as for 2.0.17,
means there is no new daemon code to look for. For a release that changes gator-rcs, the second line
must show the Go version in `packages/rcs-sidecar/go.mod`. The last two lines zip the app outside
the repository and print the zip's checksum.

```bash
grep -cF "\"$VERSION-bbd\"" "$APP/Contents/Resources/bbd/daemon-entry.cjs"
go version -m "$APP/Contents/Resources/appResources/macos/daemons/gator-rcs/arm64/gator-rcs" | head -1
ditto -c -k --keepParent "$APP" "$HOME/Gator-$VERSION.zip"
shasum -a 256 "$HOME/Gator-$VERSION.zip"
```

Also run `npm run check:security` on the release commit: the npm audits against
`config/audit-allowlist.json`, the Go checks for both RCS modules, the secret scan when `gitleaks`
is installed, and the sidecar proof (the tracked `gator-rcs` rebuilt from the committed source and
compared byte for byte). It needs the network and takes a few minutes. Every line must print `ok`,
or `SKIPPED` with a reason to note in step 11.

**3. Prepare the backup script (build Mac).** Copy the first bash block under
[Offline application-state backup](OPERATOR_RUNBOOK.md#offline-application-state-backup), from its
opening `(` to its closing `)`, into `$HOME/Gator-$VERSION-backup.sh` and change only these two
lines (with the real version):

```bash
  GATOR_BACKUP_DIR="$HOME/Library/Application Support/gator-state-backups/pre-<version>-$(/bin/date +%Y%m%d-%H%M%S)"
  GATOR_WATCHDOG_DISABLED_CONFIRMED="yes"
```

`yes` is true on this host only because step 5 pauses the reopen watchdog and checks that launchd
no longer has it. Check the copy:
`bash -n "$HOME/Gator-$VERSION-backup.sh"` must print nothing, and
`grep -n 'gator-state-backups\|="yes"' "$HOME/Gator-$VERSION-backup.sh"` must print exactly your
two changed lines.

**4. Copy and stage (build Mac, then production Mac).**

```bash
PROD=bubbles@192.168.1.11
ssh "$PROD" "mkdir -m 700 ~/.gator-deploy-$VERSION"
scp "$HOME/Gator-$VERSION.zip" docs/ops/deploy/*.sh "$PROD:.gator-deploy-$VERSION/"
scp "$HOME/Gator-$VERSION-backup.sh" "$PROD:.gator-deploy-$VERSION/backup.sh"
```

Then open a shell on the production Mac with `ssh bubbles@192.168.1.11`, type `bash`, and run the
production-Mac commands below in it. Change `2.0.17` to the new version, as on the build Mac:

```bash
VERSION=2.0.17
cd ~/.gator-deploy-$VERSION
shasum -a 256 Gator-$VERSION.zip
```

The sum must match the one from step 2. Then unpack into an owner-only `stage` folder. It is on the
same disk as `/Applications`, so the swap is a quick rename.

```bash
mkdir -m 700 stage
ditto -x -k Gator-$VERSION.zip stage
```

**5. Look before stopping (production Mac).**

```bash
cat /Applications/Gator.app/Contents/Resources/gator-build-metadata.json
launchctl print gui/$(id -u)/com.gator.reopen | grep -E 'state|runs|last exit code'
echo "last check $(( $(date +%s) - $(stat -f %m "$HOME/Library/Application Support/gator-reopen/state") )) s ago"
tail -n 3 ~/Library/Logs/gator-reopen.log
stat -f %z ~/Library/Logs/Gator/startup-error.log
ps -axww -o pid=,comm= | awk '$2 == "/Applications/Gator.app/Contents/MacOS/Gator" {print $1}'
```

The lines show, in order:

- the version installed now;
- the reopen watchdog (section 1): `state = not running` (it runs for a moment every 30 s), a
  `runs` count and `last exit code = 0`;
- how long ago its last check ended (every check saves its state file as it ends): want under
  35 s. If not, run the `echo` line again 30 s later; if it is still 35 s or more, find out why
  before deploying (section 1);
- its last log lines, only a hint: the watchdog writes a line only when something changes, so the
  newest can be days old. It should still be `gator=healthy`; if it is anything else, find out why
  before deploying (section 1);
- the size of `startup-error.log`: note it for step 9;
- the Gator main PID: expect exactly one.

Until the reopen watchdog is installed (section 1), the lines of this routine that name it fail or
do nothing: go on.

Also note what the dashboard's Google Messages (RCS) page shows now, Paired and Connected or not,
and run the RCS log command from step 9, so that step 9 can tell a deploy problem from RCS trouble
that was already there. The log's times are UTC (`date -u` prints the time now in UTC). A line
from the last few minutes means RCS is already having trouble, such as one of Google's 401 bursts,
which log repeated `RCS cookies expired` lines.

Then pause the reopen watchdog, because it would reopen Gator while steps 6 to 8 keep it stopped:

```bash
launchctl bootout gui/$(id -u)/com.gator.reopen
launchctl print gui/$(id -u)/com.gator.reopen
```

The second line must fail with `Could not find service`. If the second line does not fail, run the
block again, and do not go on to step 6 until it fails. The watchdog stays off until the end of
step 9, or until the next login. If the deploy stops early and you open the old app again, turn the
watchdog back on with the last block of step 9 once Gator answers.

**6. Stop Gator (production Mac).** Gator is offline from here until step 8 opens it again.

```bash
bash stop.sh <PID from step 5>
```

It refuses any PID that is not Gator's main executable, sends SIGTERM to that exact process (Gator
2.0.15 and later treat it as a normal quit), and waits up to 90 s until no process from
`/Applications/Gator.app` is left. Want: `all Gator processes exited` and 0 listeners on ports
1235 and 8099. If it prints `STILL RUNNING` instead, do not go on: wait a minute, and continue only
when `ps -axww -o pid=,comm= | grep -F /Applications/Gator.app/` prints nothing.

**7. Back up the state (production Mac).** The first line makes the backups folder, and is harmless
if it already exists.

```bash
install -d -m 700 "$HOME/Library/Application Support/gator-state-backups"
bash backup.sh
```

Wait for `Stopped-state backup verified and published`. If it prints anything else, do not swap:
start the old app again with `open /Applications/Gator.app`, turn the reopen watchdog back on with
the last block of step 9 once Gator answers, and look into the error first. The copy holds the
Google Messages sign-in session and Gator's saved credentials, so keep it on this Mac and delete it
in step 13.

One exception: if `backup.sh` here or `swap.sh` in step 8 refuses because Gator runs again, and
the reopen log (`tail -n 3 ~/Library/Logs/gator-reopen.log`) shows `reopened`, the pause was
missed: run step 5's pause block, take the new PID from step 5's `ps` line, and go back to step 6.

**8. Swap (production Mac).**

```bash
bash swap.sh "$VERSION" <release commit, at least its first 8 characters>
```

Before anything moves, it checks again that no Gator process runs and nothing listens on ports
1235 and 8099, and that the staged app's signature and build metadata (version, commit, clean
source) are right. Two more checks protect Gator's privacy grants, with these refusals:

- `refusing: the staged app is not signed with the owner's Apple Development certificate …`: the
  staged app is ad-hoc (for example a `package:smoke` build) or signed by someone else.
- `refusing: the staged app's designated requirement differs from the installed app's, …`: the
  installed app is certificate-signed, and macOS would treat the new one as a different app and
  drop its grants. This check is skipped when the installed app is ad-hoc, as at the first signed
  deploy.
- `refusing: cannot read the installed app's designated requirement; …`: codesign could not read
  the installed app's signature, for example because the app is missing or damaged. Do not
  override; get it reviewed.

Then it moves the old app to `rollback/`, moves the new app into `/Applications`, checks it again
and opens it. Note the UTC time on its `opening at` line. If it stops before that line, Gator is
still stopped: if `/Applications/Gator.app` is still the old version, start it with
`open /Applications/Gator.app` and, once it answers, turn the reopen watchdog back on with the last
block of step 9; if it is already the new one, roll back (step 12).

**Emergency ad-hoc deploy.** Only when no signed build can be made (the build Mac or its key is
lost, the certificate has expired, or Apple's timestamp service is down on a day a fix must go
out): build with `npm run package:smoke` in place of the step 1 build line, skip the three signing
lines of step 2, and swap with
`GATOR_ALLOW_SIGNATURE_CHANGE=yes bash swap.sh "$VERSION" <release commit>`. The override prints a
warning and skips only the two checks above. Any grant made for the signed build, such as Contacts
(or Automation, if it was granted in an AMFI-on window), then stops working until a build signed
with the same certificate name is installed again; until then, follow the rules in step 12. Keep
the step 2 reference file as it is: the next signed build must still match it. Use the same
override, deliberately, for an intended change of the requirement (a renewed certificate with a
different name, or a move to Developer ID). Then plan an AMFI-on window (step 10) for any grant
that is still needed, and replace the step 2 reference file once that build is installed.

**9. Verify (production Mac, then build Mac).** On the production Mac:

```bash
bash verify.sh <UTC time from the "opening at" line>
```

Then on the build Mac, the public ping must print `200`:

```bash
curl -s -o /dev/null -w '%{http_code}\n' https://gator.munkledata.com/api/v1/ping
```

Good looks like: one Gator main process, `gator-rcs`, `caffeinate -i -m -s -w <daemon PID>` when
**Keep macOS Awake** is on, local ping `HTTP 200`, at least one `chat.db` handle,
`startup-error.log` no bigger than in step 5, and no new `[error]` or `[fatal]` lines in bbd.log
other than `contacts load failed`, which is expected on this server (see step 10), and RCS lines
like those step 5 already found.

About a minute after opening, check RCS too, because a sidecar that cannot reach Google passes every
check above. Unless step 5 found RCS already having trouble, the dashboard's Google Messages page
shows Paired and Connected, and the command below prints no line from after the opening time. Some
of these lines are `[warn]` lines, which the rule above does not catch. For a release that rebuilds
gator-rcs (2.0.17 does, with a new Go), this and the RCS messages in step 10 are the only checks
that its network code reaches Google.

```bash
grep -E 'Temporary listen error|Fatal listen error|Could not connect with the saved session|Initial conversation snapshot failed|RCS cookies expired' ~/Library/Logs/Gator/bbd.log | tail -5
```

Then turn the reopen watchdog back on (production Mac):

```bash
launchctl enable gui/$(id -u)/com.gator.reopen
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.gator.reopen.plist
sleep 5
launchctl print gui/$(id -u)/com.gator.reopen | grep -E 'state|runs|last exit code'
echo "last check $(( $(date +%s) - $(stat -f %m "$HOME/Library/Application Support/gator-reopen/state") )) s ago"
tail -n 2 ~/Library/Logs/gator-reopen.log
```

Want `runs = 1` or more, `last exit code = 0` and `last check` under 35 s (if not, run the `echo`
line again 30 s later). The log lines are only a hint: the watchdog writes a line only when
something changes, so the newest can be days old. It should still be `gator=healthy`. If
`launchctl print` says `Could not find service`, the watchdog is still off: run the block again. If
that fails twice, or `last check` stays at 35 s or more, see section 1. The first line undoes a
`launchctl disable` (section 1) and is harmless otherwise.

**10. Look at the privacy grants and send a test message (Gator window, then the phone).** Only
look; change nothing.

- In the Gator window (on the Mac itself, or over Screen Sharing as in
  [section 3](#3-public-landing-page-dashboard-no-longer-exposed); a plain browser cannot sign in to
  the dashboard), choose **Contacts → Permissions → Refresh Permission Status** and note the
  status. While the status is Not Determined, that menu also offers **Request Permission**: do not
  choose it (see below).
- In the same window, check that **Home → Service Status** does not show `chat-database` as
  Unhealthy (see
  [Service Status rows](OPERATOR_RUNBOOK.md#gator-is-running-but-service-status-shows-degraded-or-unhealthy)).
  Full Disk Access kept working after the 2026-10-10 install, but check it after every deploy. If
  it is Unhealthy here (bbd.log:
  `backend: read path degraded; source=chat-database; outcome=unavailable`), do not follow that
  row's "Grant Full Disk Access" while AMFI is off: roll back (step 12) and get it reviewed before
  changing anything.
- Send one new short plain-text message from the phone into an existing chat and check that it
  arrives. If the release rebuilt gator-rcs, also send one RCS message from the Gator app and one
  from Google Messages on the phone, and check that each arrives.

This Mac boots with `-arm64e_preview_abi amfi_get_out_of_my_way=1`, which turns AMFI (macOS's
code-signature enforcement) off. Then macOS never shows a privacy prompt for Gator, and System
Settings may not list Gator under Automation or Full Disk Access at all. On 2026-10-11
**Contacts → Permissions → Request Permission** reached macOS and was refused without a prompt
(`CS_PLATFORM_BINARY set but not AppleSigned; prompt policy is Deny.`). So while AMFI is off, never
press Request Permission, never run `tccutil reset`, and never add, remove or switch Gator's
Contacts, Automation or Full Disk Access entries: a reset deletes a grant that only an AMFI-on
window can create again. Make such changes only inside the
[one-time AMFI-on window](OPERATOR_RUNBOOK.md#one-time-amfi-on-window-for-privacy-grants). In the
window's step 1, this Mac must print exactly `-arm64e_preview_abi amfi_get_out_of_my_way=1`. If it
prints anything else, stop and ask before step 3: the runbook's step 3 example line is right only
for that exact value.

This server does not use the Mac's contacts: the phone shows names from its own address book. So a
Contacts status other than Authorized, and the `contacts load failed` line that bbd.log gets for
each phone contacts request (logged since the 2026-10-04 install), are expected and harmless here.
The AMFI-on window is needed only when a grant that Gator actually uses is missing.

If the test message does not arrive, wait a minute and send one more, because Messages may still be
restarting. If that one does not arrive either, roll back (step 12): a build that cannot send must
not stay installed. Then find the reason in bbd.log and get it reviewed before changing anything.

A missing Automation grant ("Gator wants access to control Messages") is one possible reason. Only
the AMFI-on window can add it, and the window needs a signed build installed. So if that is the
reason, do the next signed deploy and the window in one visit at the Mac:

- build that deploy as a new version, because swap.sh refuses to reuse a deploy folder that was
  rolled back;
- run its steps 1 to 9, and at its step 10 skip the rollback for this one reason;
- start the window at its step 1 right away. Sending stays down from the swap until the window's
  step 7. If the window stops before its step 3 (AMFI is still off then), roll back (step 12) at
  once; if it stops later, its steps 10 to 12 say what to do.

Grants made for a signed build keep working after later signed deploys, because macOS ties each
grant to the app's designated requirement, which names the certificate rather than one build's code.

**11. Record it (build Mac).**

```bash
git tag -a "production/<YYYY-MM-DD>-$VERSION" "$COMMIT" -m "Gator $VERSION as installed on the production Mac on <YYYY-MM-DD>"
git push gator master "production/<YYYY-MM-DD>-$VERSION"
```

**12. Roll back (production Mac), only if the new version must come out.** The first line pauses
the reopen watchdog, as in step 5; it prints an error, which is harmless, if the watchdog is already
paused (a rollback during step 8 or 9). In both places on the second line, use the version being
backed out (the one installed now, not the one to go back to):

```bash
launchctl bootout gui/$(id -u)/com.gator.reopen
bash ~/.gator-deploy-<version>/rollback.sh <version>
```

It refuses unless `/Applications/Gator.app` is that version. Then it quits Gator, keeps that app as
`failed-<version>.app`, puts the app kept in `rollback/` back and opens it. It leaves the state
folder alone. If the older app cannot start because the newer one changed its databases, quit it
(stop.sh with its PID) and use the runbook's
[restore block](OPERATOR_RUNBOOK.md#restore-or-rollback-application-state) with the step 7 backup.
Do the same if the dashboard misbehaves after going back to an older Electron (for example from
2.0.17's Electron 44 to 2.0.16's Electron 42): an older Chromium may not read the browser data a
newer one wrote. Gator's own databases are not affected by that. Going back from 2.0.31 or later to
2.0.30 or older: RCS sends made in the minutes before the rollback can show twice in the app, and one
that later fails can keep showing as sent, so check those chats on the phone
([RCS runbook](RCS_RUNBOOK.md)).

Turn the reopen watchdog back on once Gator answers again (the older app, or the newer one if
rollback.sh refused): first
`curl -s -o /dev/null -w '%{http_code}\n' --max-time 5 http://127.0.0.1:1235/api/v1/ping` must
print `200`. If you need the restore block, leave the watchdog off until the restore is done.

```bash
launchctl enable gui/$(id -u)/com.gator.reopen
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.gator.reopen.plist
sleep 5
launchctl print gui/$(id -u)/com.gator.reopen | grep -E 'state|runs|last exit code'
echo "last check $(( $(date +%s) - $(stat -f %m "$HOME/Library/Application Support/gator-reopen/state") )) s ago"
tail -n 2 ~/Library/Logs/gator-reopen.log
```

Want the same as at the end of step 9.

Going back from a signed build to an ad-hoc one (2.0.18 or older) makes macOS treat Gator as a
different app, so any grant made for the signed build, such as Contacts (or Automation, if it was
granted in an AMFI-on window), stops working. The grant itself stays stored, and is expected to
apply again once a signed build returns (not yet tested). While the ad-hoc build runs, do not press
Request Permission and do not run `tccutil reset`, even though the desktop app's Contacts page may
suggest Request Permission. Going back to an older signed build keeps the grants. Never roll back,
or swap in any other build, while AMFI is on during an AMFI-on window.

**13. Clean up, once the new version is trusted.** This deletes the kept app and the state copy, so
there is no quick way back afterwards. A failed backup attempt leaves a folder ending in
`.incomplete` next to the state copy; it holds the same secrets, so delete it too. On the production
Mac:

```bash
rm -rf ~/.gator-deploy-<version> "$HOME/Library/Application Support/gator-state-backups/pre-<version>-<time>"
launchctl print gui/$(id -u)/com.gator.reopen | grep -E 'runs|last exit code'
echo "last check $(( $(date +%s) - $(stat -f %m "$HOME/Library/Application Support/gator-reopen/state") )) s ago"
```

The last two lines show that the reopen watchdog is on again: want a `runs` count,
`last exit code = 0` and `last check` under 35 s (if not, run the `echo` line again 30 s later). If
`launchctl print` says `Could not find service`, turn it back on with the last block of step 9.

On the build Mac:

```bash
rm "$HOME/Gator-<version>.zip" "$HOME/Gator-<version>-backup.sh"
```

Keep `$HOME/gator-signing-requirement.txt` on the build Mac: it is the reference for step 2 of
every later deploy, not a leftover.

---

## 1. Reopen watchdog

> **Status on this host (2026-10-21):** installed on 2026-10-21 and accepted by the drill below,
> with Gator 2.0.27 (`f0c399eb`), macOS 27.0.1 and port 1235. Thresholds: two empty checks at least
> 25 s apart, at most 3 reopens in 24 hours. `shasum -a 256`:
> `e984148d3dd45e6b9406ecac9ba06e80b9c84b1b1111c13785b71b46534d03b1` for `gator-reopen.sh` and
> `3011d2f875698a0ba5d27b7e729c086d67748ad499b6f7f680fef057cd7d25b1` for `com.gator.reopen.plist`.
> Drill (UTC): Gator quit with `stop.sh` at 21:28:08; `gator=not-running` at 21:28:20;
> `reopened; reopens-in-24h=1` at 21:28:51; `gator=healthy` at 21:29:21; then both pings, a test
> message from the phone, and the counts reset. The install deleted the five files of the 2026-07
> `com.gator.watchdog`. The 2.0.28 deploy (23:24 UTC) was the first to pause and resume it.

**Why it exists:** Gator restarts its own background service when that service crashes (at most
5 times a minute), but nothing reopens Gator itself. If Gator quits or crashes, or the Mac restarts,
it stays down until someone opens it; on 2026-07-08 that caused an outage of several hours. The
reopen watchdog checks at login and every 30 seconds, and opens Gator again when it is gone. Gator's
own **Auto Start** setting stays at **Do Not Auto Start**: the watchdog's check at login already
starts Gator, and one thing that starts Gator is easier to reason about than two.

It follows
[Liveness and optional watchdog health](OPERATOR_RUNBOOK.md#liveness-and-optional-watchdog-health).
It replaces the 2026-07 `com.gator.watchdog`, which killed whatever listened on port 1235 and pinged
`localhost`, which can mean the IPv6 address `::1`, while Gator listens on IPv4 only. That one stays
retired; its repository copy is the quarantined marker `docs/ops/gator-watchdog.sh`.

**What it does.** Each check does one of these:

1. **Gator is gone** (no `/Applications/Gator.app/Contents/MacOS/Gator` process of this user) on two
   checks at least 25 s apart: it opens `/Applications/Gator.app`. It does so only when no other
   process from the app is left, nothing answers on port 1235, and Gator's data folder exists. One
   empty check is not enough, because Gator's own **Full Restart** has no main process for a moment.
2. **Gator runs:** it pings `http://127.0.0.1:1235/api/v1/ping` (5 s limit, exact answer
   `{"status":200,"message":"Success","data":{"pong":true}}`) and notes in its log whether Gator
   answers. That is information only: it never stops, signals or reopens a Gator that runs.
   `gator=not-answering` is normal for about a minute after Gator opens; if it lasts, see
   [Gator won't start](OPERATOR_RUNBOOK.md#gator-wont-start).
3. **Limits:** at most 3 reopens in 24 hours. When that limit or a missing data folder stops it, it
   writes one `needs-a-person` line and does nothing more. After more than 90 s without a check (a
   restart of the Mac, a login, a pause, the Mac asleep) it counts a missing Gator afresh, but the
   reopens keep counting until they are 24 hours old or you reset the counts (**Reset its counts**,
   below).

| Piece                 | Repository file                                                                 | On the production Mac                                                      |
| --------------------- | ------------------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| Script                | [docs/ops/watchdog/gator-reopen.sh](ops/watchdog/gator-reopen.sh)               | `~/bin/gator-reopen.sh` (0600; launchd runs it with `/bin/bash`)           |
| LaunchAgent           | [docs/ops/watchdog/com.gator.reopen.plist](ops/watchdog/com.gator.reopen.plist) | `~/Library/LaunchAgents/com.gator.reopen.plist` (label `com.gator.reopen`) |
| Log, fixed lines only |                                                                                 | `~/Library/Logs/gator-reopen.log` (0600)                                   |
| Counts                |                                                                                 | `~/Library/Application Support/gator-reopen/state` (0600, folder 0700)     |

The log and the counts hold no secrets, and Gator never reads them. **Erase All Local Gator Data**
leaves all four alone.

**Install (once).** Gator must be running and answering, and **Auto Start** must be **Do Not Auto
Start**. On the build Mac, in the repository at the commit that has these files:

```bash
PROD=bubbles@192.168.1.11
ssh "$PROD" "mkdir -m 700 ~/.gator-reopen-install"
scp docs/ops/watchdog/gator-reopen.sh docs/ops/watchdog/com.gator.reopen.plist docs/ops/deploy/stop.sh "$PROD:.gator-reopen-install/"
shasum -a 256 docs/ops/watchdog/gator-reopen.sh docs/ops/watchdog/com.gator.reopen.plist docs/ops/deploy/stop.sh
```

On the production Mac (`ssh bubbles@192.168.1.11`, then `bash`), look first:

```bash
cd ~/.gator-reopen-install
shasum -a 256 gator-reopen.sh com.gator.reopen.plist stop.sh
id -u
curl -s --max-time 5 http://127.0.0.1:1235/api/v1/ping; echo
launchctl print gui/$(id -u)/com.gator.watchdog
ls -l ~/Library/LaunchAgents/com.gator.server.plist
ls -l ~/bin ~/Library/LaunchAgents ~/Library/Logs/gator-watchdog.log
```

Want: the same three sums as on the build Mac; `501` (the script and its LaunchAgent are written for
this account, so stop if it is anything else); exactly
`{"status":200,"message":"Success","data":{"pong":true}}`; the `launchctl print` line and the
`com.gator.server.plist` listing both fail (the old watchdog is not loaded and Auto Start is off);
and, among the files listed, the five old watchdog files that the next block deletes:
`com.gator.watchdog.plist`, `gator-watchdog.log`, `gator-watchdog.sh`,
`gator-watchdog.sh.bak-2026-07-23` and `gator-watchdog.sh.bak-20260727`. Then delete exactly those
five and install the new watchdog:

```bash
rm ~/Library/LaunchAgents/com.gator.watchdog.plist ~/Library/Logs/gator-watchdog.log
rm ~/bin/gator-watchdog.sh ~/bin/gator-watchdog.sh.bak-2026-07-23 ~/bin/gator-watchdog.sh.bak-20260727
ls ~/bin ~/Library/LaunchAgents ~/Library/Logs | grep -F gator-watchdog
install -m 600 gator-reopen.sh ~/bin/gator-reopen.sh
install -m 600 com.gator.reopen.plist ~/Library/LaunchAgents/com.gator.reopen.plist
plutil -lint ~/Library/LaunchAgents/com.gator.reopen.plist
bash -n ~/bin/gator-reopen.sh && echo "script parses"
launchctl enable gui/$(id -u)/com.gator.reopen
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.gator.reopen.plist
sleep 5
launchctl print gui/$(id -u)/com.gator.reopen | grep -E 'state|run interval|runs|last exit code'
echo "last check $(( $(date +%s) - $(stat -f %m "$HOME/Library/Application Support/gator-reopen/state") )) s ago"
tail -n 3 ~/Library/Logs/gator-reopen.log
ls -l ~/Library/Logs/gator-reopen.log "$HOME/Library/Application Support/gator-reopen/state"
ls -ld "$HOME/Library/Application Support/gator-reopen"
```

Want: nothing from the `ls … | grep` line (the old files are gone), `OK` from `plutil`,
`script parses`, `run interval = 30 seconds`, `runs = 1`, `last exit code = 0`, `last check` under
35 s (if not, run the `echo` line again 30 s later), the log lines `… gator-reopen: watching` and
`… gator-reopen: gator=healthy` (at a first install there is no state file yet, so the first check
writes both), `-rw-------` for the log and `state`, and `drwx------` for their folder. macOS may
show a "Background Items Added" notice (the item may be called `bash`): that is this job; leave it
allowed in **System Settings → General → Login Items & Extensions**. launchd keeps the old label
disabled in its override database; that is harmless. Keep the install folder for the acceptance
drill below.

**Check it.**

```bash
launchctl print gui/$(id -u)/com.gator.reopen | grep -E 'state|run interval|runs|last exit code'
echo "last check $(( $(date +%s) - $(stat -f %m "$HOME/Library/Application Support/gator-reopen/state") )) s ago"
tail -n 20 ~/Library/Logs/gator-reopen.log
```

Want a `runs` count, `last exit code = 0` and `last check` under 35 s. Every check saves the state
file as it ends, so its age shows that the checks still run; if it is 35 s or more, run the `echo`
line again 30 s later. The log is only a hint: a line is written only when something changes, so
the newest can be days old.

Log lines (UTC). The word after `ping=` is `refused` (nothing listens on 1235), `timeout` (no answer
in 5 s), `wrong-answer`, `no-answer` or `ok`.

| Line                                            | Meaning                                                                 | What to do                                                                                                                     |
| ----------------------------------------------- | ----------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `watching`                                      | the first check after more than 90 s without one, or after a reset      | nothing; a restart, a login or a pause that leaves more than 90 s between two checks leads to it                               |
| `gator=healthy`                                 | Gator answers (written when this becomes true)                          | nothing                                                                                                                        |
| `gator=not-answering; ping=…`                   | Gator runs but does not answer (written when this becomes true)         | nothing in the first minute after Gator opens; if it lasts, see [Gator won't start](OPERATOR_RUNBOOK.md#gator-wont-start)      |
| `gator=not-running`                             | the first check that found no Gator                                     | nothing; the next check decides                                                                                                |
| `reopened; reopens-in-24h=N`                    | it opened Gator                                                         | at 3, find out why Gator keeps going down                                                                                      |
| `reopen-failed; open-exit=N`                    | `open` failed; this counts toward the limit                             | check that `/Applications/Gator.app` is there                                                                                  |
| `waiting; reason=gator-processes-still-exiting` | Gator is gone, but one of its processes is left                         | see **A Gator process is left**                                                                                                |
| `waiting; reason=port-in-use; ping=…`           | Gator is gone, but something answers on port 1235                       | same                                                                                                                           |
| `waiting; reason=more-than-one-gator`           | two Gator main processes                                                | quit both, then open Gator once                                                                                                |
| `needs-a-person; reason=too-many-reopens`       | 3 reopens in 24 hours                                                   | find the cause in `~/Library/Logs/Gator/bbd.log` and `startup-error.log`, fix it, open Gator, and reset the counts             |
| `needs-a-person; reason=no-gator-data-folder`   | Gator's data folder is missing (an erase or a restore)                  | finish the restore, or after an erase uninstall the watchdog; once the folder is back, the next check may open Gator by itself |
| `check-failed; reason=process-list`             | `ps` failed                                                             | if it repeats, look into it                                                                                                    |

**A Gator process is left.** If a `waiting` line is the newest one for more than 2 minutes, an old
Gator process, usually its daemon (a `Gator Helper` whose parent is now 1), may still be holding
port 1235. The watchdog never signals a process, so look yourself:

```bash
lsof -nP -iTCP:1235 -sTCP:LISTEN
ps -axww -o pid=,ppid=,comm= | grep -F /Applications/Gator.app/
```

If what is left is an old `Gator Helper` with parent 1: run `kill -TERM <its PID>`; only if that
same PID is still there 30 s later, `kill -KILL <its PID>`. The watchdog opens Gator at its next
check.

**Pause it** whenever Gator must stay closed: deploys (section 0 does this), the runbook's backup
and restore blocks, or quitting Gator on purpose. A pause lasts until you turn the watchdog back on,
or until the next login:

```bash
launchctl bootout gui/$(id -u)/com.gator.reopen
```

To turn it back on, use the same block as at the end of section 0's step 9:

```bash
launchctl enable gui/$(id -u)/com.gator.reopen
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.gator.reopen.plist
sleep 5
launchctl print gui/$(id -u)/com.gator.reopen | grep -E 'state|runs|last exit code'
echo "last check $(( $(date +%s) - $(stat -f %m "$HOME/Library/Application Support/gator-reopen/state") )) s ago"
tail -n 2 ~/Library/Logs/gator-reopen.log
```

Want `runs = 1` or more, `last exit code = 0` and `last check` under 35 s (if not, run the `echo`
line again 30 s later). While Gator runs, the newest log line should be `gator=healthy`, but that
is only a hint: a line is written only when something changes, so it can be days old. If
`launchctl print` says `Could not find service`, run the block again. If that fails twice, or
`last check` stays at 35 s or more, check that the plist is there and valid
(`plutil -lint ~/Library/LaunchAgents/com.gator.reopen.plist`) and that **System Settings →
General → Login Items & Extensions** still allows the item (it may be called `bash`).

For the [AMFI-on window](OPERATOR_RUNBOOK.md#one-time-amfi-on-window-for-privacy-grants), or
anything else that restarts the Mac while Gator must stay closed, keep it off across restarts with
the block below. Afterwards turn it back on with the same block as at the end of section 0's
step 9; its first line undoes the `disable`.

```bash
launchctl disable gui/$(id -u)/com.gator.reopen
launchctl bootout gui/$(id -u)/com.gator.reopen
```

When a restore puts Gator's data folder back, the very next check may open Gator, so keep the
watchdog paused until the restore is done, as the runbook's restore blocks require. Before **Erase
All Local Gator Data**, uninstall it (**Uninstall**, below). If you forget, it finds no data folder
and writes `needs-a-person; reason=no-gator-data-folder` instead of opening Gator, which would
create fresh state.

**Reset its counts** after fixing whatever made it stop. Pause it first, because a check that is
running would write the old counts back:

```bash
launchctl bootout gui/$(id -u)/com.gator.reopen
rm "$HOME/Library/Application Support/gator-reopen/state"
launchctl enable gui/$(id -u)/com.gator.reopen
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.gator.reopen.plist
sleep 5
launchctl print gui/$(id -u)/com.gator.reopen | grep -E 'state|runs|last exit code'
echo "last check $(( $(date +%s) - $(stat -f %m "$HOME/Library/Application Support/gator-reopen/state") )) s ago"
tail -n 2 ~/Library/Logs/gator-reopen.log
```

Want the same as when turning it back on.

**Changing Gator's port.** The watchdog pings port 1235, like the deploy scripts and Caddy. With
another port every ping says `refused`: the log shows `gator=not-answering; ping=refused` while
Gator runs, but reopening still works. Update the script first anyway: pause the watchdog, change
`PING_URL` in `docs/ops/watchdog/gator-reopen.sh` and in its test, install that copy as in
**Install**, change the port, and turn the watchdog back on.

**After a restart of the Mac** nothing runs until someone unlocks FileVault at the keyboard and
logs in; the watchdog cannot help at that screen. About 30 s after login it opens Gator.

**After a macOS update.** The production Mac installs macOS updates by itself: macOS 27.2 arrived
that way on 2026-10-27 and restarted the Mac, and Gator came back by itself. If an update's restart
waits at the FileVault screen instead, someone must unlock it at the keyboard, as after any restart.
After an update, check on the production Mac:

```bash
curl -s -o /dev/null -w '%{http_code}\n' --max-time 5 http://127.0.0.1:1235/api/v1/ping
launchctl print gui/$(id -u)/com.gator.reopen | grep -E 'state|runs|last exit code'
echo "last check $(( $(date +%s) - $(stat -f %m "$HOME/Library/Application Support/gator-reopen/state") )) s ago"
nvram boot-args
```

Want `200` from the ping (Gator answers), the watchdog lines as in **Check it**, with `last check`
under 35 s, and `boot-args`, a tab and exactly `-arm64e_preview_abi amfi_get_out_of_my_way=1`. If
`nvram boot-args` prints anything else, stop and ask before changing anything: the AMFI-off setup
(section 0, step 10) depends on it. Then send one iMessage and one RCS message from the Gator app on
the phone, and check that each arrives.

**Uninstall.**

```bash
launchctl bootout gui/$(id -u)/com.gator.reopen
rm ~/Library/LaunchAgents/com.gator.reopen.plist ~/bin/gator-reopen.sh
rm -r "$HOME/Library/Application Support/gator-reopen"
launchctl print gui/$(id -u)/com.gator.reopen
```

The last line must fail. The log stays until you delete it.

**Acceptance drill** (after installing, and after any change to the script; about 5 minutes, with
Gator offline for about 1 minute). Record Gator's version and commit (`gator-build-metadata.json`),
`sw_vers`, port 1235, the two watchdog `shasum -a 256` values, the thresholds (two empty checks at
least 25 s apart; at most 3 reopens in 24 hours), the UTC times and the log lines. Leave process
IDs and private paths out of the record.

1. In a second ssh window: `tail -f ~/Library/Logs/gator-reopen.log`.
2. Quit Gator the way deploy step 6 does, with the reviewed `stop.sh` copied at install. The first
   line prints Gator's main PID; pass it to the second:

    ```bash
    ps -axww -o pid=,comm= | awk '$2 == "/Applications/Gator.app/Contents/MacOS/Gator" {print $1}'
    bash ~/.gator-reopen-install/stop.sh <PID from the first line>
    ```

    Want `all Gator processes exited`. Someone at the Mac may instead quit from Gator's menu bar
    icon. Never stop Gator by name or by port, and never with `osascript`.

3. Expect `gator=not-running`; about 25 to 60 s later `reopened; reopens-in-24h=1`; maybe
   `gator=not-answering; ping=refused`; then `gator=healthy`. Then check the local ping, the
   public ping from the build Mac, **Home → Service Status**, the Google Messages page and one
   test message from the phone.
4. Reset the counts with the **Reset its counts** block, so that the drill's reopen does not use up
   the day's limit. The log then shows `watching` and `gator=healthy`.
5. Remove the install folder: `cd ~ && rm -r ~/.gator-reopen-install`.

If Gator is not back within 2 minutes, or the log shows anything else, remove the watchdog with
the **Uninstall** block above. A pause ends at the next login, and section 0's resume blocks would
undo a `launchctl disable`. Then open Gator with `open /Applications/Gator.app` and treat it as a
blocker, as the runbook says; never widen what the watchdog may do.

**History.** The 2026-07 `com.gator.watchdog` (`~/bin/gator-watchdog.sh`) was verified on
2026-07-23 by suspending the daemon; its recovery relied on killing whatever held port 1235. It was
disabled at the 2026-10-04 install and stays retired.

---

## 2. Caddy access logging

**Why it exists:** to record every web request that reaches the server (Caddy previously kept
no access log, so there was no way to tell whether anyone hit the exposed dashboard).

**Where the log is:** `~/caddy/logs/access.log` — one JSON line per request, auto-rotated
(10 MB per file, 10 files kept, 90 days). Caddy's own operational log stays in
`~/caddy/logs/caddy.err.log` (access requests are excluded from it).

**Read it** (the first command follows the log live; Ctrl-C stops it):

```bash
tail -f ~/caddy/logs/access.log
```

```bash
# who is hitting the server, by source IP (most frequent first)
grep -o '"remote_ip":"[^"]*"' ~/caddy/logs/access.log | sort | uniq -c | sort -rn
```

Your own traffic looks like: LAN `192.168.1.x`, Tailscale `100.x.x.x`, loopback `127.0.0.1`/`::1`
(and `192.168.1.1` is the router when the Mac reaches its own public domain). **Anything else is
an outside visitor.**

**How it's configured:** in the Caddy JSON config `~/caddy/caddyfile.json` —

- the `munkledata` server has `"logs": {}` (turns on access logging), and
- a top-level `"logging"` block routes the `http.log.access` logger to the file above and
  excludes it from the default (stderr) log.

**Disable it:** remove the `"logging"` block **and** the server's `"logs": {}` from
`~/caddy/caddyfile.json`, then reload (see the reload cheatsheet). Config backups are saved as
`~/caddy/caddyfile.json.bak-*`.

---

## 3. Public landing page (dashboard no longer exposed)

**What changed:** `gator.munkledata.com` used to serve the full admin dashboard to the internet.
Now it serves a static landing page for `/` and every non-API path; only `/api/*` and
`/socket.io/*` proxy to the backend (`localhost:1235`). The phone app is unaffected (it only uses
`/api/*` + `/socket.io/*`).

> **Correction (2026-07-30):** this section previously claimed "`/api/v1/admin/*` returns 404".
> That is **not** what the edge config does. It still forwards two historical paths above the 404
> rule, although the daemon no longer implements the command dispatcher:
>
> | Route                        | Public?                       |
> | ---------------------------- | ----------------------------- |
> | `POST /api/v1/admin/command` | proxied, then returns **404** |
> | `GET /api/v1/admin/status`   | **proxied to :1235**          |
> | any other `/api/v1/admin/*`  | static 404                    |
>
> `GET /api/v1/admin/status` remains password-authenticated. First-class `/api/v1/admin/*`
> operations enforce their own authentication and local-admin policy; do not rely on the edge
> path filter as the admin boundary.
>
> **The edge filter is path-only and cannot be the whole defence.** Every operation is also
> published as a Socket.IO event under `/socket.io/*`, which Caddy _does_ forward. As of
> 2026-07-30 the daemon no longer mounts any `/api/v1/admin/` operation as a socket event
> (`ADMIN_PATH_PREFIX` in `packages/bbd/src/api/socketAdapter.ts`), which is what makes the edge
> rule meaningful. See `docs/archive/SECURITY_AUDIT_2026-07-30.md` finding #2.

| Piece             | Path                                                        |
| ----------------- | ----------------------------------------------------------- |
| Landing page HTML | `~/gator-web/index.html`                                    |
| Caddy config      | `~/caddy/caddyfile.json` (the `gator.munkledata.com` route) |

**Reach the admin dashboard privately** (it's no longer on the public URL):

- open the **Gator app window** directly on the Mac, or
- share the Mac's screen (for example macOS Screen Sharing over Tailscale) and use the Gator window
  there. A browser tunnel to port 1235 does not work: the dashboard signs in only inside the Gator
  window (it has no login page), so a plain browser cannot load its data.

**Revert to serving the dashboard publicly** (not recommended): restore a
`~/caddy/caddyfile.json.bak-*` backup and reload.

### Parallel staging endpoint (2026-09-13)

`https://gator-next.munkledata.com` is a separate validation endpoint for the Gator running on
`munkles-macbook-pro`. It leaves `gator.munkledata.com` and the production Gator on this host
unchanged. The staging route applies the same public path restrictions as production, but proxies
the allowed API and Socket.IO paths to Caddy's loopback-only `127.0.0.1:2284` upstream. The local
LaunchAgent at
`/Users/munkle/Library/LaunchAgents/com.munkledata.gator-caddy-tunnel.plist` maintains an SSH reverse
forward from that Caddy-host listener to Gator's loopback-only `127.0.0.1:1234` listener. Gator is not
directly bound to the LAN or Tailscale interface.

The revised route passed Caddy JSON validation and reload, and the remote loopback listener answered
through the reverse forward. Public TLS and `/api/v1/ping` returned 200, the public root continued to
serve the static landing page rather than Gator's private dashboard, authenticated API requests and
Socket.IO upgrades succeeded from the Samsung, and the admin-path filter remained in place. The
bounded Caddy access-log evidence contained no credential query marker or unredacted Authorization
header. This endpoint depends on the staging Mac, its Gator app, the private SSH path, and the local
tunnel LaunchAgent remaining healthy.

**Home-network transport update (2026-10-03):** The local tunnel now connects to
`bubbles@192.168.1.11`, the verified home-network address of the same remote Mac. Its existing SSH
host key matches the previously trusted Tailscale target. Only the SSH destination changed;
strict host-key checking and the loopback-only `127.0.0.1:2284:127.0.0.1:1234` forwarding remain.
Tailscale stays off, as selected by the owner while at home. The public ping returned **200** and
unauthenticated server-info returned **401** after reloading only the tunnel job. The remote
forward was confirmed listening on `127.0.0.1:2284`, and Gator's local listener process did not
change. This address requires home-network reachability; away-from-home access must use an
available, verified route rather than silently enabling Tailscale's saved exit-node setting.
The previous local tunnel plist and verification receipt are retained in
`../gator-mac-prebuild-checks-2026-10-03-q1xfzw6e/`, relative to the repository root.

The exact pre-SSH-tunnel Caddy rollback copy is
`/Users/bubbles/caddy/caddyfile.json.pre-gator-ssh-tunnel-20260913-final`. During rollback, restore
and reload that Caddy configuration **before** stopping or unloading the local tunnel LaunchAgent;
otherwise Caddy will continue sending requests to a listener that has disappeared. Confirm Caddy no
longer targets `127.0.0.1:2284`, then boot out the exact local LaunchAgent label and remove its plist
only if the tunnel is being retired permanently. The rollback copy restores the earlier upstream
configuration, whose reachability must be verified separately before it is relied upon.

---

## 4. Rotating the server password

**Rotate whenever the password may have been exposed.** Reusable query credentials were permanently
removed on **2026-09-13**. The former `BBD_LEGACY_QUERY_AUTH` setting is no longer read or forwarded,
so it cannot restore the retired behavior. Older builds could accept the credential as a URL query
parameter (`?password=` / `?guid=` / `?token=`), and Caddy logs full request URIs. A legacy client
using that form wrote the live password into `~/caddy/logs/access.log` on every request. That is
exactly how it leaked in July 2026 (16,690 plaintext copies across the access archives and
`caddy.err.log`).

Every new password save requires at least 15 Unicode characters because this password is a single
authentication factor. Prefer a long generated value or passphrase and do not add predictable
character substitutions merely to satisfy composition rules. An existing shorter password remains
usable after upgrade, but it cannot be replaced by another value below the current minimum. See
[NIST SP 800-63B](https://pages.nist.gov/800-63-4/sp800-63b.html) for the current single-factor
password requirements.

The authenticated `server-info` response retains `legacy_query_auth: false` and reports
`legacy_query_auth_removal_date: "2026-09-13"` for client compatibility. Retire any client that still
tries query authentication rather than weakening the server to accommodate it.

Short-lived `downloadGrant` URLs are safer than putting the reusable server password in a URL, but
they are still credentials. A grant is a relative URL scoped to one resource for at most 120
seconds, and may be replayed for `GET`, `HEAD`, or range reads until expiry. A Gator restart or
server-password rotation invalidates it early. Never share the URL, and redact the `downloadGrant`
query value from Caddy, proxy, and support logs. Clients should mint grants through authenticated
`POST /api/v1/download-grants` using HTTP Bearer or Socket.IO handshake auth.

**Check whether the current password is in the logs:**

```bash
ssh bubbles@100.88.163.43 'cd ~/caddy/logs; { gzcat access*.gz; cat access.log caddy.err.log; } \
  | grep -c "guid=\|password=\|token=\|downloadGrant="'
```

> Use **`gzcat`**, not `zcat` — on macOS `zcat` expects `.Z` and fails on `.gz` (silently producing
> nothing, which will make a scrub look like it succeeded when it did nothing).

**Rotate it** from the local Gator dashboard on the Mac under **Settings → Connection**, then use
**Save password** and confirm the setting updated. Do not try to recover the local admin capability
from `ps` or the process environment: production transfers it once over a private in-process channel
and intentionally never places it in arguments or environment variables.

On current dashboard-backed builds, the durable save immediately changes new HTTP authentication,
disconnects every existing Socket.IO session admitted by the old shared password across all active
listeners, and invalidates outstanding short-lived download grants. Scoped device-credential
sessions use independent credentials and are not disconnected by a shared-password rotation; review
and revoke those credentials separately when the incident scope requires it.

**Then verify the old one is actually dead.** The first command must print `old: 401` and the second
`new: 200`:

```bash
curl -s -o /dev/null -w "old: %{http_code}\n" -H "Authorization: Bearer <OLD>" \
  https://gator.munkledata.com/api/v1/server/info
curl -s -o /dev/null -w "new: %{http_code}\n" -H "Authorization: Bearer <NEW>" \
  https://gator.munkledata.com/api/v1/server/info
```

Use the `Authorization` header for these checks, never `?password=` — Caddy redacts the header but
logs the query string.

Run the verification immediately after the save. If an old shared-password Socket.IO client remains
connected, treat the installed build as old or unverified: restart Gator to close every session and
investigate before restoring public access. A restart is also a reasonable defense-in-depth step for
a credential-exposure incident, but current source no longer relies on it for ordinary rotation.

**Scrub the old password from the logs afterwards** (rotate first — otherwise you destroy the
evidence while the credential is still live):

```bash
# guard the replace: refuse unless the result is non-empty AND lost exactly the matching lines
printf 'OLD-PASSWORD\n' > /tmp/.pat && chmod 600 /tmp/.pat
for f in ~/caddy/logs/access*.gz; do
  hits=$(gzcat "$f" | grep -c -F -f /tmp/.pat); [ "$hits" -eq 0 ] && continue
  before=$(gzcat "$f" | wc -l); gzcat "$f" | grep -v -F -f /tmp/.pat | gzip > "$f.clean"
  after=$(gzcat "$f.clean" | wc -l)
  [ "$after" -gt 0 ] && [ "$after" -eq $((before - hits)) ] && mv "$f.clean" "$f" || rm -f "$f.clean"
done
# caddy.err.log: truncate-in-place keeps Caddy's open file descriptor valid
grep -v -F -f /tmp/.pat ~/caddy/logs/caddy.err.log > /tmp/.e && cat /tmp/.e > ~/caddy/logs/caddy.err.log
rm -f /tmp/.e /tmp/.pat
```

---

## 5. Secrets at rest (how the FCM key is stored)

**The macOS Keychain cannot hold a secret larger than 96 bytes.** `security` reads the `-w` value
with `getpass(3)`, which caps at 128 characters, discards the rest, and **still exits 0** — so an
oversized write reports success while storing a truncated prefix. Measured:

| raw bytes | base64 | exit | read back                   |
| --------- | ------ | ---- | --------------------------- |
| 96        | 128    | 0    | 96 — intact                 |
| 97        | 132    | 0    | **96 — silently truncated** |
| 1704      | 2272   | 0    | **96 — silently truncated** |

So since 2.0.14: **the Keychain holds one 32-byte data key; `config.db` holds the ciphertext.**
Secrets are AES-256-GCM envelopes in a `secrets` row, separate from the config blob.

```bash
# what is stored (values are ciphertext; nothing sensitive is printed)
ssh bubbles@100.88.163.43 'python3 -c "
import sqlite3,json,os
p=os.path.expanduser(\"~/Library/Application Support/gator-server/config.db\")
rows=dict(sqlite3.connect(\"file:%s?mode=ro\"%p,uri=True).execute(\"select key,value from config\"))
print(sorted(json.loads(rows.get(\"secrets\",\"{}\"))))"'

# there must be NO plaintext key on disk: the count must be 0
ssh bubbles@100.88.163.43 'cd ~/Library/Application\ Support/gator-server; \
  cat config.db config.db-wal config.db-shm | strings | grep -c "BEGIN PRIVATE KEY"'
```

**If you ever see a non-zero count**, the plaintext is lingering in stale pages. Purge it with the
daemon STOPPED (a VACUUM in WAL mode needs a checkpoint _after_ it, or the main file keeps the old
bytes — this was a real bug fixed in 2.0.15):

With the reopen watchdog installed, pause it first (section 1) and turn it back on afterwards with
the block at the end of section 0's step 9.

Then stop Gator the way section 0 does (steps 5 and 6), never with `osascript`. Run the two lines
below in a folder that holds `stop.sh`: a deploy folder that step 13 has not deleted yet
(`~/.gator-deploy-<version>`), or one you copy `docs/ops/deploy/stop.sh` into as in step 4. The
first line prints Gator's main PID; pass it to the second.

```bash
ps -axww -o pid=,comm= | awk '$2 == "/Applications/Gator.app/Contents/MacOS/Gator" {print $1}'
bash stop.sh <PID from the first line>
```

Want `all Gator processes exited`. If it prints `STILL RUNNING`, or someone at the Mac quit Gator
from its menu bar icon instead, go on only when
`ps -axww -o pid=,comm= | grep -F /Applications/Gator.app/` prints nothing. Then purge and open
Gator again:

```bash
sqlite3 ~/Library/Application\ Support/gator-server/config.db \
  "PRAGMA wal_checkpoint(TRUNCATE); VACUUM; PRAGMA wal_checkpoint(TRUNCATE);"
chmod 600 ~/Library/Application\ Support/gator-server/config.db*
open /Applications/Gator.app
```

> **Never delete the `__bbd_secrets_data_key__` Keychain item.** Every envelope is encrypted under
> it. Losing it does not destroy the secrets — the daemon reports them unavailable and leaves the
> ciphertext untouched — but they are unreadable until the key is restored.

---

## 6. Firefox restart job

> **Status on this host (2026-11-01):** installed on 2026-11-01 at 19:10 MST, with Firefox 159.0
> and macOS 27.2. The first run, asked for with `restart-now` while the owner watched over Chrome
> Remote Desktop, restarted Firefox in 15 s and logged `restarted; reason=restart-now;
> front=messages`; the screen showed only Messages. macOS asked once whether "bash" may control
> "Firefox", and the owner clicked Allow. The next cookie refresh (19:14) applied Firefox's new
> cookies, and the job's next run (19:15) left Firefox alone, as it should within the hour.
> `shasum -a 256`:
> `fa599c7f8cc8a3a160fc2835d57e05dfb0cd716b33293a6d97a0a866bbf930be` for
> `gator-firefox-restart.sh`, `a5611bface9b92a4508e9adfbe409b61fae12aa31dbbb0b4860589eeb0e0b13a`
> for `com.gator.firefox-restart.plist` and
> `809d874922c7890325482d4106f08b5fd3752f4af5e9c42ebb12f8499e67e60d` for `user.js`. That `user.js`
> was installed earlier the same day and met Firefox's real update from 158.0.1 to 159.0: the
> What's New page stayed closed. A one-time Mozilla promo page ("friends") still opened that time;
> the line that cancels such pages was added right after, and no promo has tested it yet.

**Why it exists:** Gator's RCS works only while the Firefox window on this Mac shows Google Messages:
Firefox renews Google's sign-in cookies there, and Gator copies them every 5 minutes (see the
[RCS runbook](RCS_RUNBOOK.md#automated-refresh)). Firefox ran for days
without a restart, so updates for Firefox and for Messages sat waiting, and after a Firefox update a
Mozilla page could open in front of Messages. This job restarts Firefox about once an hour, and
opens it again if it ever closes.

**What it does.** launchd runs it at login and every 5 minutes. Each run does at most one of these:

1. **Firefox is not running:** it opens Firefox. Its home page, Messages, is the only page that
   opens.
2. **A restart is due** (the last one began an hour ago or more) **and nobody has used the Mac's
   keyboard or mouse for 10 minutes:** it asks Firefox to quit, as choosing Quit from its menu does,
   waits up to 60 s for every Firefox process to close, and opens Firefox again. A waiting update
   installs itself during that restart.
3. **After every open** it checks for up to 90 s that the front window's title has "messages" in
   it. If another page is in front, it restarts once more, because Firefox shows such pages only
   once. The title is compared, never logged.

It never forces Firefox to quit and never reads or changes Firefox's profile. If Firefox does not
close within 60 s, it leaves it running and tries again an hour later. After 3 failed restarts in a
row it stops restarting (`needs-a-person`), but it still opens a Firefox that has closed. Gator's
RCS keeps working during a restart; only the cookie renewal pauses for those seconds.

| Piece                 | Repository file                                                                                 | On the production Mac                                                                         |
| --------------------- | ----------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| Script                | [docs/ops/firefox/gator-firefox-restart.sh](ops/firefox/gator-firefox-restart.sh)               | `~/bin/gator-firefox-restart.sh` (0600; launchd runs it with `/bin/bash`)                     |
| LaunchAgent           | [docs/ops/firefox/com.gator.firefox-restart.plist](ops/firefox/com.gator.firefox-restart.plist) | `~/Library/LaunchAgents/com.gator.firefox-restart.plist` (label `com.gator.firefox-restart`)  |
| Firefox settings      | [docs/ops/firefox/user.js](ops/firefox/user.js)                                                 | `user.js` in `~/Library/Application Support/Firefox/Profiles/x5jjgup9.default-release` (0600) |
| Log, fixed lines only |                                                                                                 | `~/Library/Logs/gator-firefox-restart.log` (0600)                                             |
| Counts                |                                                                                                 | `~/Library/Application Support/gator-firefox-restart/state` (0600, folder 0700)               |

Firefox reads `user.js` each time it starts, after its own saved settings, so `user.js` wins. It
turns off the What's New page and Mozilla's one-time promo pages, opens only the home page (no
restored tabs, and no "Restore Session" page after a crash), and turns off the "Quit Firefox?" and
"Leave page?" boxes that would block a quit. The profile folder is the one that Firefox's
`installs.ini` names for this copy of Firefox. Firefox's own settings file from before `user.js`
was added is kept beside it as `prefs.js.gator-bak-2026-11-01`.

**Install (once).** On the build Mac, in the repository at the commit that has these files:

```bash
PROD=bubbles@192.168.1.11
ssh "$PROD" "mkdir -m 700 ~/.gator-firefox-install"
scp docs/ops/firefox/gator-firefox-restart.sh docs/ops/firefox/com.gator.firefox-restart.plist docs/ops/firefox/user.js "$PROD:.gator-firefox-install/"
shasum -a 256 docs/ops/firefox/gator-firefox-restart.sh docs/ops/firefox/com.gator.firefox-restart.plist docs/ops/firefox/user.js
```

On the production Mac (`ssh bubbles@192.168.1.11`, then `bash`):

```bash
cd ~/.gator-firefox-install
shasum -a 256 gator-firefox-restart.sh com.gator.firefox-restart.plist user.js
shasum -a 256 "$HOME/Library/Application Support/Firefox/Profiles/x5jjgup9.default-release/user.js"
id -u
install -m 600 gator-firefox-restart.sh ~/bin/gator-firefox-restart.sh
install -m 600 com.gator.firefox-restart.plist ~/Library/LaunchAgents/com.gator.firefox-restart.plist
plutil -lint ~/Library/LaunchAgents/com.gator.firefox-restart.plist
bash -n ~/bin/gator-firefox-restart.sh && echo "script parses"
```

Want: the same three sums as on the build Mac; the installed `user.js` with the same sum as the
copy (if not, copy it with `install -m 600 user.js` to that folder; Firefox uses it from its next
start); `501`; `OK` from `plutil`; and `script parses`.

The first restart needs one macOS permission, so start the job while someone watches the Mac's
screen, in person or over Chrome Remote Desktop. Ask for a restart, then load the job:

```bash
mkdir -p -m 700 "$HOME/Library/Application Support/gator-firefox-restart"
touch "$HOME/Library/Application Support/gator-firefox-restart/restart-now"
launchctl enable gui/$(id -u)/com.gator.firefox-restart
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.gator.firefox-restart.plist
```

macOS asks whether **"bash" may control "Firefox"**: click **Allow**. If the box was missed, or the
log says `quit-failed; reason=not-allowed` or `reason=error`, turn the switch on under **System
Settings → Privacy & Security → Automation → bash → Firefox**, then ask again:

```bash
touch "$HOME/Library/Application Support/gator-firefox-restart/restart-now"
launchctl kickstart gui/$(id -u)/com.gator.firefox-restart
```

About 2 minutes later, check:

```bash
launchctl print gui/$(id -u)/com.gator.firefox-restart | grep -E 'state|run interval|runs|last exit code'
tail -n 5 ~/Library/Logs/gator-firefox-restart.log
grep -F 'rcs scheduled refresh' ~/Library/Logs/Gator/bbd.log | tail -n 2
```

Want `run interval = 300 seconds`, `last exit code = 0`, the log line
`… gator-firefox-restart: restarted; reason=restart-now; front=messages`, only Messages on the
screen, and no `rcs scheduled refresh failing` line from the last 5 minutes. Gator copies Firefox's
cookies every 5 minutes; bbd.log keeps the line of each run (`rcs scheduled refresh;
result=applied`) only when `persistLogs` is on, and otherwise only a warning when the result turns
from working to failing or back. macOS may show a "Background Items Added" notice (the item may be
called `bash`): that is this job; leave it allowed in **System Settings → General → Login Items &
Extensions**.

**Check it.**

```bash
launchctl print gui/$(id -u)/com.gator.firefox-restart | grep -E 'state|runs|last exit code'
echo "last check $(( $(date +%s) - $(stat -f %m "$HOME/Library/Application Support/gator-firefox-restart/state") )) s ago"
tail -n 20 ~/Library/Logs/gator-firefox-restart.log
```

Want `last exit code = 0` and `last check` under 450 s: every run saves the state file as it ends,
and a run that restarts Firefox takes up to 2 minutes. Expect about one `restarted` line an hour
while nobody uses the Mac.

Log lines (UTC). `front=` says what the front window showed after the open: `messages`, `other`
(another page) or `unknown` (no title within 90 s; `title-check=` says why).

| Line                                            | Meaning                                                                    | What to do                                                                              |
| ----------------------------------------------- | -------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| `opened; reason=not-running; front=…`           | Firefox was not running, so it opened it                                   | nothing, unless it repeats: then find out why Firefox keeps closing                     |
| `restarted; reason=hourly; front=messages`      | the hourly restart worked                                                  | nothing                                                                                 |
| `restarted; reason=restart-now; front=…`        | a restart that someone asked for                                           | nothing                                                                                 |
| `restarted; reason=front-not-messages; front=…` | another page was in front, so it restarted once more                       | nothing if `front=messages`; if it says `front=other`, look at what Firefox opens       |
| `…; front=unknown; title-check=not-allowed`     | it may not ask Firefox for its window's title                              | turn on **bash → Firefox** under Automation (see **Install**)                           |
| `…; front=unknown; title-check=…`, other words  | no title within 90 s                                                       | if it repeats, look at the screen                                                       |
| `quit-failed; reason=not-allowed`               | macOS did not let it control Firefox; Firefox kept running                 | turn on **bash → Firefox** under Automation                                             |
| `quit-failed; reason=…`, other words            | Firefox did not take the quit; it kept running                             | if it repeats, look at the screen                                                       |
| `quit-timeout; firefox-processes-left`          | part of Firefox was still running 60 s after the quit                      | nothing once; if only leftovers stayed, the next run opens Firefox; if it repeats, look |
| `open-failed; open-exit=N`                      | `open` failed                                                              | check that `/Applications/Firefox.app` is there; the next run tries again               |
| `skipped; reason=mac-in-use`                    | a restart is due, but someone used the Mac in the last 10 minutes          | nothing; it restarts once the Mac has been idle for 10 minutes                          |
| `skipped; reason=idle-unknown`                  | it could not read how long the Mac has been idle                           | if it repeats, look into it: no hourly restarts happen meanwhile                        |
| `waiting; reason=firefox-still-exiting`         | Firefox's main program is gone, but part of it (or its updater) still runs | nothing for a few minutes; if it stays, look at the screen                              |
| `waiting; reason=more-than-one-firefox`         | two Firefox main programs                                                  | quit both; the next run opens one                                                       |
| `needs-a-person; reason=too-many-failures`      | 3 failed restarts in a row                                                 | fix the cause (see the lines before it), then **Reset its counts**                      |
| `check-failed; reason=process-list`             | `ps` failed                                                                | if it repeats, look into it                                                             |

**Restart Firefox now**, for example after changing `user.js`:

```bash
touch "$HOME/Library/Application Support/gator-firefox-restart/restart-now"
launchctl kickstart gui/$(id -u)/com.gator.firefox-restart
```

**Pause it** whenever Firefox must stay closed or must not restart, for example while you use that
Firefox window yourself for a while (quitting Firefox on purpose without a pause gets it reopened
within 5 minutes). A pause lasts until you turn the job back on, or until the next login:

```bash
launchctl bootout gui/$(id -u)/com.gator.firefox-restart
```

Turn it back on:

```bash
launchctl enable gui/$(id -u)/com.gator.firefox-restart
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.gator.firefox-restart.plist
```

**Reset its counts** after fixing whatever made it stop. Pause it first, because a run that is
going on would write the old counts back:

```bash
launchctl bootout gui/$(id -u)/com.gator.firefox-restart
rm "$HOME/Library/Application Support/gator-firefox-restart/state"
launchctl enable gui/$(id -u)/com.gator.firefox-restart
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.gator.firefox-restart.plist
```

**Uninstall.**

```bash
launchctl bootout gui/$(id -u)/com.gator.firefox-restart
rm ~/Library/LaunchAgents/com.gator.firefox-restart.plist ~/bin/gator-firefox-restart.sh
rm -r "$HOME/Library/Application Support/gator-firefox-restart" ~/Library/Logs/gator-firefox-restart.log
```

That leaves `user.js`, which is harmless on its own. To remove it too, delete it from the profile
folder. The settings it made stay in Firefox until you reset them on its `about:config` page; they
are harmless too. Do not put `prefs.js.gator-bak-2026-11-01` back for this: it would also undo every
other settings change since 2026-11-01 and bring back the old update marker and the queued promo
page.

**Retired: the cookie-refresh job.** A second LaunchAgent, `com.gator.rcs-refresh`
(`~/bin/gator-rcs-refresh.py`, log `~/Library/Logs/gator-rcs-refresh.log`), used to ask Gator for
the 5-minute cookie refresh over a socket. Gator now runs that refresh itself (RCS runbook,
[Automated refresh](RCS_RUNBOOK.md#automated-refresh)) and no longer opens the socket, so the old
job can only log `refresh result=unavailable`. After the first deploy that has the in-Gator refresh,
remove it once:

```bash
launchctl bootout gui/$(id -u)/com.gator.rcs-refresh
rm ~/Library/LaunchAgents/com.gator.rcs-refresh.plist ~/bin/gator-rcs-refresh.py
```

Its log then stops growing; keep it as a record or delete it. This Firefox restart job is separate
and stays.

---

## Caddy reload cheatsheet

Caddy's TLS uses a Cloudflare token from `~/caddy/.env`, so you must load that env before
validating/reloading or TLS provisioning fails. Validate before applying; the reload is graceful, so
no connections are dropped:

```bash
set -a; . ~/caddy/.env; set +a
CADDY=~/caddy/caddy_darwin_arm64_custom
"$CADDY" validate --config ~/caddy/caddyfile.json
"$CADDY" reload --config ~/caddy/caddyfile.json
```

Caddy runs under the `com.munkledata.caddy` LaunchAgent. The config is native JSON — edits with
`plutil`/Python must keep it valid JSON, and temp files must end in `.json` (or `validate`
mis-parses them as Caddyfile syntax).
