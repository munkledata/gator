# Live phone validation — 2026-09-07 to 2026-09-08

> **Evidence class: LOCAL-DEV SUPPORTING ONLY.** This session used a locally sideloaded
> `0.1.42` APK, not the exact `0.1.43` / version-code-59 Google Play candidate. These results can
> identify defects and support implementation work, but they do not close `DEVICE-01`, `STORE-01G`,
> `ANDROID-02`, `ANDROID-03A`, or any exact-candidate release gate.

> **Release-status update (2026-09-08):** The former `0.1.43` / version-code-59 artifact is now
> superseded and prohibited from upload or replacement-candidate credit. No current uploadable
> candidate exists. The original run and the remediation follow-up below remain local-development
> supporting evidence only.

No credential, server URL, device serial, account identifier, conversation title, message body,
notification body, QR payload, or screenshot is retained in this file.

## Session boundary

- Device: Samsung SM-S938U1, Android 16 / API 36, arm64-v8a. The serial is intentionally omitted.
- App: `com.bluegreengatorapps.messages`, version `0.1.42`, locally sideloaded.
- Installed APK SHA-256:
  `5e2613271880d590983fc1a8faee6420b3c647f779730c6c95320b0f15165a93`.
- App source/build state: local dirty development snapshot; not Play-delivered and not eligible for
  release-candidate credit.
- Server: the locally packaged Gator `2.0.15-bbd` build on the real macOS host and real system
  services. Setup state was backed up while stopped before pairing, and every copied SQLite database
  passed `quick_check`.
- Pairing credential entry was completed by the owner. It was not read back, logged, or recorded.
- Existing personal conversations were never opened. No message was marked read, sent, changed,
  reacted to, deleted, or used as a notification target.

## Passed local-device observations

| Area                    | Sanitized result                                                                                                                                                                                                                                                                                       |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Artifact/install        | The installed base APK hash matched the local artifact; package, version, ABI, Android version, and device model matched the session ledger.                                                                                                                                                           |
| Pairing and sync        | Manual pairing reached the inbox, retained one server device registration, and restored the saved session after ordinary app process death.                                                                                                                                                            |
| Inbox accessibility     | Messages, Settings, New Message, FaceTime, Mark All Read, search, and conversation-filter controls were exposed without opening a conversation.                                                                                                                                                        |
| Filter draft            | A temporary Unread filter selection was cancelled; reopening showed the original All selection and no persisted change.                                                                                                                                                                                |
| Global search           | A unique synthetic query returned No Results and showed the server-assisted newest-50 search message. No result was opened.                                                                                                                                                                            |
| New Message             | Empty-state controls and the disabled Start action were correct. A synthetic recipient draft required discard confirmation, survived Cancel, and disappeared only after Discard.                                                                                                                       |
| FaceTime                | Empty-state Video/Audio controls were present and Start FaceTime Call remained disabled. No call was started.                                                                                                                                                                                          |
| Theme Studio            | A synthetic theme-name edit survived Keep Editing, then Discard removed it without saving.                                                                                                                                                                                                             |
| Folder editor           | A synthetic new-folder name enabled Save, survived Cancel, and was removed by Discard without saving.                                                                                                                                                                                                  |
| Privacy/legal pages     | Storage & File Privacy and Legal & Notices remained scrollable through their final sections at normal size and temporary font scale 2.0.                                                                                                                                                               |
| Notification permission | The granted state was observed. A controlled ADB denial showed the denied guidance and opened Gator's Android notification settings; the original grant and `USER_SET` state were restored and the app again showed enabled.                                                                           |
| Notification enrollment | The server retained exactly one FCM device row with valid registration JSON and a non-empty encrypted push envelope. This proves enrollment only, not delivery.                                                                                                                                        |
| Android handoffs        | Notification settings and battery-usage settings opened the correct Android activities and returned to Gator without changing those settings.                                                                                                                                                          |
| Offline recovery        | With Wi-Fi and mobile data temporarily disabled over USB, Gator exposed Offline and Retry Live Updates. Restoring both returned it to Connected without relaunch.                                                                                                                                      |
| Server outage recovery  | Stopping and restarting the packaged server exposed Reconnecting, then cleared automatically without replacing the phone's device registration.                                                                                                                                                        |
| Ordinary process death  | `am kill` removed the background process; relaunch used a new process, retained the account, and returned to the expected route without a crash. No force-stop was used.                                                                                                                               |
| Secure Screen           | With App Lock off, enabling Secure Screen made the Gator portion of an ADB screenshot completely black. The setting was restored to Off and the capture was deleted.                                                                                                                                   |
| App Lock                | Expired-background and cold-process launches showed biometric authentication before protected content. The Recents card was blank except for the Gator icon. A return within the grace window exposed only the previously open nonprivate page and did not prompt again. App Lock was restored to Off. |
| Share containment       | Installed-package queries returned zero Gator handlers for `SEND text/plain`, `SEND image/png`, and `SEND_MULTIPLE image/png`.                                                                                                                                                                         |
| Portrait scope          | Forcing the system user-rotation request to 90 degrees left Gator at portrait `1440x3120` with display rotation 0. The original locked-portrait policy was restored.                                                                                                                                   |
| Permission inventory    | Expected notification, camera, microphone, contacts-read, and visual-media permissions were declared. Reviewed forbidden permissions were absent. Contacts remained ungranted.                                                                                                                         |
| Privacy/crash scan      | A 2,898-line process-log sample contained zero URL-like strings, authorization/password terms, or token-like secret shapes. The crash buffer contained zero Gator or fatal-exception matches.                                                                                                          |

## Findings that remain open

1. **Packaged macOS permission probes are broken.** Functional Full Disk Access was proven by the
   daemon's open Messages database handles and matching TCC grant, but packaged
   `node-mac-permissions` and `node-mac-contacts` fail to load on macOS 26.6.2 with
   `missing LC_UUID load command`. The dashboard therefore reports a false Full Disk Access failure,
   and packaged Contacts access is not trustworthy. Remove the `-Wl,-no_uuid` linker option, rebuild,
   add packaged addon load/`LC_UUID` verification, and re-grant the rebuilt artifact.
2. **Server Management is only partially compatible.** Reachability, latency, version, sync state,
   and private-API-disabled status rendered, but Statistics remained unavailable and Server Health
   left several fields unknown. The app still depends on the retired generic `/admin/command` shape
   while the remediated server exposes typed admin routes. Align the companion app with the current
   admin contract and repeat this device check.
3. **Predictive Back did not satisfy its acceptance criterion.** The installed manifest opts in and
   edge gestures navigated without a crash, but two settings-only captures showed only Android's Back
   indicator, not the required destination preview. New Message, Theme Studio, and Folder discard
   guards worked with ordinary Back. `ANDROID-02` remains open for a real held edge gesture plus the
   complete Composer/chat/scheduled/voice matrix on an eligible candidate.
4. **Settings search misses a visible feature name.** Searching for `secure` did not reveal Secure
   Screen; searching for the broader General section did. Add the visible label/search synonyms to
   the General keyword bag.
5. **Folder name is not programmatically labelled.** The visual Folder name label appeared, but the
   Android editable node had neither text nor content description while empty. This confirms the
   documented label-association accessibility gap.

## Remediation follow-up — 2026-09-08

> **Evidence class: LOCAL-DEV SUPPORTING ONLY.** This follow-up used a newly bundled, debug-signed
> `0.1.42` / version-code-1 arm64 APK installed in place. It is not a production AAB, Play-delivered
> build, or release candidate and closes no release or device gate.

- **Artifact identity:** SHA-256
  `fde6ab3fa215af466a7c400977d1db9386aa5b708fb4307bd221e8e73c4f9136`. The installed base APK
  pulled back from the phone matched that digest byte for byte. The signing certificate matched the
  installed development app, and pairing/data survived the in-place update. The earlier corrected
  `c881fcaddfd37612456ad5183eb35413378cefd8ec6b801d524fc2f015963717` and
  `1ad10a5087752490fb4c8315e2194cd28584b2cf58f0d0e702492ff032ef9bcc` and
  `1ecf8cb27fd67f3c7819864c5340ea3b759aa882618d0a31459d6ff054a01d17` builds were superseded before
  handoff by the final Health truthfulness and narrowed reconnect-state fixes.
- **Build provenance:** An intermediate APK was rejected after its source map exposed a stale
  temporary checkout and the phone reproduced the old Settings-search bug. The final APK was
  explicitly rooted to the live companion repository; its source map resolved the current Settings
  source and its embedded bundle contained the corrected keyword sequence before installation. A
  repository-path-derived Metro cache namespace now prevents different checkouts from sharing this
  class of stale transform. The APK's embedded bundle hash also matched the newly generated bundle
  exactly. Prior `0.1.42` install observations therefore do not transfer to this artifact.
- **Test boundary:** Settings and Folder checks used the installed app directly. Health and
  Statistics used the phone's existing USB loopback pairing with deterministic, non-private typed
  fixtures. Current server source and backend-smoke coverage register and exercise all eight typed
  health routes. Anonymous probes against the locally running package returned `401`, but Gator
  authenticates `/api/**` before route lookup, so that result does not distinguish an existing route
  from a missing one. No real server credential was read or changed. Authenticated real-runtime and
  public Caddy behavior remain unproven.

| Initial finding                | Follow-up observation                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | Remaining boundary                                                                                                                                                                                                                                                                                                                                                         |
| ------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1 — macOS permission probes    | The linker/package defect was remediated. Every packaged native addon contains `LC_UUID`, loads in packaged Electron, and passed package smoke/verifier checks. Dashboard Contacts also reported Available on this Mac.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | The rebuilt macOS permission screen and exact TCC state were not observed together, so the GUI/TCC gate remains open.                                                                                                                                                                                                                                                      |
| 2 — Health/Management contract | Server Management displayed the current typed Statistics snapshot as Messages, Photos, and Videos. Chats, Handles, Attachments, Locations, all Restart actions, and View Logs were absent. Server Health rendered typed helper availability, Find My key states, push, environment, uptime, proxy/TLS, public-IP, RCS-capability, and alerts data. `available: false` rendered as Unavailable. A controlled alerts-endpoint failure rendered Server alerts as Unavailable rather than None and did not offer Clear Alerts. A deterministic `GAIA_LOGGED_OUT` event rendered RCS as Disconnected with the in-app instruction to tap Re-authenticate. Pressing that action against a deterministic success fixture changed the same row to Connected and removed the stale warning. | The public Caddy policy still blocks exact `GET /api/v1/admin/findmy/keys/status` and `GET /api/v1/admin/network/public-ip`, and the public backend must be brought to the current server build before exact-path validation. No real Google credential or production RCS bridge was used; authenticated live-runtime behavior remains open. Clear Alerts was not invoked. |
| 3 — Predictive Back            | No implementation change was made because the current Expo Router experimental stack does not preserve the required discard-guard semantics or destination preview.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | `ANDROID-02` remains open/NO-GO pending a compatible navigation implementation and its full candidate matrix.                                                                                                                                                                                                                                                              |
| 4 — Settings search            | On the corrected APK, the exact query `secure` returned Secure Screen and no no-match message.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | Resolved for this local artifact only; exact-candidate evidence remains open.                                                                                                                                                                                                                                                                                              |
| 5 — Folder label               | The empty editable field exposed the accessibility name `Folder name`; Save was present but was not pressed.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | The single control is resolved locally. The full TalkBack/device matrix remains open.                                                                                                                                                                                                                                                                                      |

`ANDROID-02`, `ANDROID-03A`, `DEVICE-01`, `STORE-01G`, exact-candidate, Play, external-device,
public-proxy, and full macOS GUI/TCC gates remain open. No remediation-plan checkbox or release status
was changed by this follow-up.

## Not run and why

- Real send/receive, reply, reaction, edit/unsend, retry, attachment, deletion, chat search, and
  notification-action paths require an approved isolated synthetic conversation. Running them on
  this account could change personal read state or send a real message.
- Actual FCM notification delivery, killed-process push decryption, notification actions, and the
  RCS attempt-A/attempt-B matrix lacked a working server-side Google delivery credential and the
  approved isolated synthetic target needed for on-device V2 delivery.
- Fresh install, upgrade, Play delivery signature, public-CA/self-signed TLS, Play declarations,
  and device-catalog checks require the exact Play candidate and external release setup.
- TalkBack requires a person to listen and navigate; automating it could speak private conversation
  names. Low-storage testing would require an unsafe amount of storage pressure on this personal
  phone. Contacts, camera, microphone, and media-picker denial matrices could expose personal data.
- Disconnect/forget/wipe and cleanup of the only paired registration were intentionally not run so
  the owner's working setup remained intact.

## Restored state after the original live-host pass

The remediation follow-up ended in the separate local-fixture state described below; this list is
retained as the restoration record for the original live-host pass.

- App Lock: Off.
- Secure Screen: Off.
- Navigation: original three-button mode (`navigation_mode=0`); predictive animation override Off.
- Font scale: original `0.8`.
- Rotation: original `lock 0`, accelerometer rotation Off, user rotation 0.
- Wi-Fi and mobile data: both restored On.
- Notifications: granted with the original `USER_SET` flags; Android app-op default Allow.
- Contacts: ungranted, unchanged.
- App/server: Gator process alive, Live Updates Connected, server health `{"ok":true}`,
  one listener, and active phone connections.
- Captures: zero matching local or device test captures remain.
- Crash buffer: zero Gator/fatal-exception matches.

## Remediation follow-up handoff state

- The app is open on the non-private Server Health fixture screen and remains paired to the
  loopback-only test account; the USB `18888` reverse mapping and deterministic fixture are active
  for immediate inspection. This is not the real Gator server.
- The controlled RCS action used only a fixed mock response. No Google credential or real server
  credential was read, submitted, changed, or stored by the test.
- The final installed APK hash is
  `fde6ab3fa215af466a7c400977d1db9386aa5b708fb4307bd221e8e73c4f9136`; the process crash count is
  zero.
- All local and device XML/screenshot proof files were removed after inspection.

This phone follow-up did not close a remediation parent or release-checklist gate. A separate source
reconciliation marked two already-implemented `FEATURE-08` app child bullets complete; its parent
remains open for exact-device evidence and product decisions.

## 2026-09-09 packaged Keychain-outage validation (SEC-15)

This Mac-only exercise used the final locally packaged arm64 `Gator.app`; it did not use the phone,
create a phone credential, or alter the paired-device state.

- Four copied SQLite databases passed read-only `PRAGMA quick_check` before the exercise. The exact
  pre-lock state and the first, invalid evidence attempt were retained separately under
  `~/Library/Application Support/gator-state-backups/` so either state remains recoverable.
- The first launch was not counted because the login Keychain became unlocked during startup. The
  exact pre-lock backup was restored before a controlled retry.
- During the retry, a detached noninteractive Keychain read remained blocked while packaged Gator
  reached health. The existing encrypted password ciphertext was unchanged, the recoverable
  envelope remained present, and neither a verifier nor a plaintext password appeared.
- Saving a harmless synthetic OAuth credential produced the visible error `The OAuth client could
  not be saved. Try again.` Neither its public identifier nor secret envelope was committed, the
  prior ciphertext remained unchanged, and no plaintext canary file was found.
- After the Keychain was explicitly unlocked, relaunch migration created exactly one canonical
  scrypt verifier, removed the recoverable password envelope and purge marker, left no plaintext
  password, and removed the legacy password Keychain item.
- One more packaged restart returned healthy, preserved the verifier exactly, and did not recreate a
  recoverable password envelope.

This evidence closes SEC-15's packaged locked-Keychain startup, fail-closed secret-write,
ciphertext-preservation, migration/tombstoning, and restart requirements. Gator was left healthy;
phone pairing and SEC-16 device evidence remain separate work.
