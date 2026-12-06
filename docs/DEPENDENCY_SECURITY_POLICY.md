# Dependency security policy

This policy applies to every npm workspace in this repository. The local security check,
`npm run check:security` (`scripts/check-security.mjs`), is the source of truth since the GitHub
workflows were retired on 2026-11-06. Run it on the commit that will be merged or released; every
line must print `ok`, or `SKIPPED` with a reason that the release record repeats.

## Vulnerability thresholds

Runtime dependencies and build/development dependencies are reported separately because they pose
different risks. Both reports currently use a deliberately strict threshold: any known vulnerability
of **low severity or higher fails the check**.

- **Runtime policy:** `npm audit --omit=dev --audit-level=low --json` covers packages shipped with or
  loaded by the application. Any finding blocks merge and release until the dependency is patched,
  removed, or an explicitly reviewed, time-bounded exception is recorded.
- **Build-tool policy:** `npm audit --audit-level=low --json` covers the full dependency graph,
  including compilers, test tools, and packaging tools. These packages can execute while producing a
  release, so any finding also blocks merge and release under the same exception rule.

Do not lower either threshold merely to make the check pass. Build-tool exceptions live in
`config/audit-allowlist.json`: each entry names the package and the npm advisory number, explains why
the vulnerable code is unreachable here, names an owner, and carries an expiry date after which the
check fails again until the entry is reviewed. The runtime audit never uses the allowlist. As of
2026-11-06 the list holds the two development-only `glob` and `minimatch` advisories reachable only
through electron-builder, expiring 2027-01-15 (the owner chose to wait for electron-builder 27).
NPM-DEV-01 was retired on 2026-10-11; its record is below.

## Integrity, inventory, and licenses

- `npm ls --all --json` must return a complete dependency tree with no reported problems. Missing,
  invalid, extraneous, or peer-conflicted packages fail the dependency job.
- `npm sbom --sbom-format cyclonedx` must produce a non-empty CycloneDX inventory of the npm package
  graph. `npm run check:security` writes that SBOM, both audit reports and the tree into a report
  folder (`GATOR_SECURITY_REPORT_DIR`, or a temporary folder whose path it prints). This npm inventory does not describe standalone native executables bundled
  under `packages/server/appResources`.
- `config/dependency-license-policy.json` is an exact allowlist, not a pattern match. A dependency
  whose license expression is absent from that list fails `scripts/dependency-license-policy.test.mjs` (part of `npm test`). A package with missing registry
  metadata is accepted only when its exact version, source URL, integrity value, and local license
  hash match a reviewed exception.
- `package-lock.json` is authoritative. Install and audit evidence must come from `npm ci`; no check
  ever updates the lockfile.

## Native payload inventory and storage

The npm CycloneDX SBOM and `packages/server/appResources/native-binary-manifest.json` are
complementary inventories, not substitutes. The SBOM records packages resolved by npm. The signed
native manifest records every approved executable copied from `appResources`, including its product
version, architecture, exact bytes, source signature, provenance, and security-review status.
Packaging and runtime checks use the native manifest to reject an undeclared or changed payload;
package verification separately enforces the signing policy before release. Git LFS only changes
how Git transfers and stores large files; it does not prove a binary's origin or safety, so the
manifest and signing checks remain required.

The zrok v2 payload has one explicit admission transform. Its original official archive is pinned by
the release checksum, GitHub asset digest, and SLSA provenance attestation to the exact upstream tag,
workflow, and source revision. The extracted upstream macOS binary reports a Developer ID Team ID but
fails strict signature verification, so that metadata is recorded as invalid rather than trusted.
Only after the original payload hash and build metadata match does the repository replace the broken
seal with a valid no-timestamp ad-hoc hardened-runtime seal. Packaging then re-signs the copied
payload with the build profile's identity (ad-hoc, Apple Development or Developer ID), refreshes the
signed manifest copy, and requires strict nested-signature verification, no entitlements, and the
same kind of signature as the outer app (for a certificate, also the same Team ID). This preserves
upstream provenance without shipping or trusting a known-invalid code signature.

The Messages helper has a separate `developer-id-resign-v1` packaging transform. Before production
signing, bounded no-follow snapshots require single-link regular helper and manifest files and the
exact reviewed Apple Development-signed hash and size. The pre-sign helper bytes are retained across
the asynchronous signing operation. After nested signing, private copies of those source bytes and
the final helper are normalized with the same deterministic ad-hoc signing operation and must be
byte-identical. The hook records that comparison, the final hash and size, and the actual
Developer-ID identifier, leaf-certificate fingerprint, approved Team ID, hardened-runtime state,
empty entitlements, strict-verification result, and secure timestamp. An exclusive temporary file is
atomically installed as the manifest before the final outer seal, then the manifest, helper, and app
seal are checked again. Package verification independently repeats the content comparison, extracts
both real leaf certificates, and finishes with another complete app-seal check. Runtime accepts
either the exact untransformed local source payload or the complete outer-sealed transform shape. A
refreshed digest or self-asserted certificate without that chain is rejected.

The separate `local-adhoc-resign-v1` transform applies only to local packaging, and always leaves an
actual ad-hoc helper signature. Its record has two outer forms: an actual ad-hoc app
(`local-compatible`), or an app signed with one Apple Development certificate
(`local-apple-development`), whose exact certificate SHA-1 and Team ID the package verifier pins. It
reuses the same pinned source capture and independent canonical content comparison, retains
hardened runtime and empty helper entitlements, and rejects certificate metadata for the helper or
a mix of local and Developer-ID records. The final helper bytes remain hash-bound to the sealed
manifest.
This signing form passed isolated AMFI-on signature validation on macOS 27.0.1 while preserving the
launcher's never-named snapshot and anonymous credential delivery. There is no runtime re-signing,
named-file fallback, or weakening of the Developer-ID release policy. Actual helper authentication
on each installed candidate remains an independent acceptance requirement.

`.gitattributes` applies Git LFS prospectively to the three admitted native payload paths—ARM64
`gator-rcs`, ARM64 `zrok`, and the ARM64e Messages helper—and to each exact retained helper source
bundle. New revisions of those paths must be added with Git LFS available. This policy deliberately
does not rewrite repository history: a history rewrite would change existing commit IDs and disrupt
active branches and release evidence. Older commits and existing clones may therefore still contain
large blobs directly. That accepted storage residue is separate from the requirement that every
current packaged payload match the native manifest.

One Private API artifact is now admitted: the macOS 26+ Messages helper at the exact
`private-api/macos11/BlueBubblesHelper.dylib` path. Its complete source history is preserved in the
hash-pinned repository bundle
`provenance/bluebubbles-helper/bluebubbles-helper-46e4af0ee23b3cebc0ef6d9ce55df7f367a626a8.bundle`
because the reviewed revision is not published by the historical upstream remote. The build command,
unsigned and signed hashes, ARM64e architecture, protocol-v3 Messages role, install name, Apple
Development Team ID, hardened-runtime flag, empty entitlement set, Apache-2.0 helper license, and
CocoaAsyncSocket 7.6.5 dual-license notice are pinned in the native manifest. The daemon-to-helper
credential on file descriptor 4 binds the per-boot secret to the canonical launcher PID; the helper
retains the socket peer-PID and effective-user checks without using the macOS-27-sandboxed `getppid()`
call. Earlier artifacts passed the live protocol-v3 handshake, one-to-one new-chat, and existing-chat
JPEG/PNG and PDF acceptance.
The current repository artifact is the FP-006 helper built from, and pinned at, source revision
`46e4af0ee23b3cebc0ef6d9ce55df7f367a626a8`: signed SHA-256
`8bf5b306ff5e0f4b245713944c5d82c7de525c8202c8f0009ae5984eca908ef7`, unsigned SHA-256
`a545b3ee75151fe3a3af720a56c666544774deaa847299c5dd14492331cc0f93`, size 676016 bytes, Mach-O
UUID `9F27618F-985C-33E4-B27C-F1ABABC36A6B`. Its complete source bundle has SHA-256
`96f71bd9a5df6c5aadfa11d82c0726a28078fd475f44649a31904bce80454bd2`. It keeps every reviewed
command, adds the FP-006 restore commands and the exact group create and group name removal
commands, and lets reviewed group commands accept `any;+;` addresses through a stricter
exact-group proof. Its FP-006 attachment caps are 1000 MiB per file and 1000 MiB per message,
and its one-to-one lookup also finds a chat held under its other spelling (`any;-;X` or
`iMessage;-;X`) or not yet loaded, such as a note-to-self chat. It also adds `send-narrow-group-formatted-message`, formatted text to an exact existing iMessage group, and its source no longer holds the macOS 10 or FaceTime helpers. The helper validator passed 348
checks with zero failures and all 134 checked selectors resolved; source review and Apple Development signature verification
passed. No package, installation, or live check has run against these bytes yet; every FP-006
capability still defaults to off.

The preceding artifact is source revision
`49514a1c4b4b1b273c0a3eab3bb329e8ed769465`, signed SHA-256
`4e7a8f51ca22cd3b6c8c6b9af26db0e24f4e31cf9d262a119fcad17895a490f3`, and size 601520 bytes.
Its complete source bundle has SHA-256
`170472340e6e59f77cba24c3e137f33da1f4e18d6ce2ada818f7b6dbe95e325c`. It adds only the fixed
`send-narrow-plain-message` command for bounded unstyled text in a proven existing one-to-one
iMessage chat, dispatches once, and acknowledges the actual native object's canonical message UUID.
The explicit server `/api/v1/message/imessage-text` route preserves that exact identity; it does not
change requests that explicitly select AppleScript. Durable success receipts last 90 days, while
post-dispatch uncertainty remains a nonexpiring tombstone and must never trigger fallback or replay.
The existing helper validator passed 200 checks with zero failures; 23 relevant runtime selectors
resolved. Source review, Messages-only build, strict Apple Development signature verification, 12
focused existing admission checks, 7 focused server checks, and server/protocol typechecks passed.
The local Mac package built at `2026-09-30T00:06:23Z` passed full package verification and strict
app-signature verification; manifest SHA-256 is
`a445cc69e1f08b76e4e702aaec3eea1218063a10452563c2e6a04633907e0d3e`. This dirty-source local
package is not clean-release evidence. Installation in `/Applications/Gator.app`, strict installed
app seal, 486-file/link package-copy equivalence, and authenticated fresh Messages loading passed.
The previous app and stopped state are retained privately under the plain-identity backup recorded
in the operator runbook; all nine copied SQLite stores passed immutable read-only `quick_check`.
Refreshed helper/injector health is HEALTHY and local/public ping returned HTTP 200. Overall readiness
remains NOT READY for separate RCS degradation. Matching Samsung ordinary-send acceptance remains
open; the installed Play code 79 does not contain this new client path.

The preceding artifact, source revision
`c4741a5b84db6de8b67902b47d53fab72b7f9b26` and signed SHA-256
`6b76db925eba8678e21cd626625530d9d959e543d94150818030702c23ef4e16`, passed source, build,
signature, and admission review. It repairs narrow Unsend's macOS 27 edit-history guard: both
supported getters must exist, the previous-edit count must be zero, and the part must not be edited.
Constant-only Release diagnostics identify a rejected stage without recording message data,
identifiers, or exceptions. The existing validator passed 186 checks with zero failures and both new
runtime selectors resolved. No other command, guard, signing entitlement, protocol, or dispatch
boundary changes. Local package verification, installation in `/Applications/Gator.app`, strict
app-signature verification, 893-file package/copy equivalence, and authenticated helper loading passed
for these exact bytes. The local Gator package truthfully records `sourceDirty: true`; it is not
clean-release evidence. The subsequent server-only correction and positive Mac/Samsung Unsend and
cold-reopen acceptance are recorded in the root post-remediation plan; those results remain bound to
the preceding helper and server build, not the new plain-text artifact. Local/public ping returned
HTTP 200, but overall readiness at the replacement checkpoint was
NOT READY because of unrelated degraded/unhealthy RCS readiness.

The preceding `859636d...` artifact was packaged, installed, and authenticated locally. Its
Mac/Samsung Play v79 checks accepted edit, effects, formatted server sync, one-disposable-message
deletion, and current-location delivery/rendering; Unsend was rejected before dispatch. The narrow
helper commands remain on, and each live capability still requires the exact verified
artifact and an authenticated helper connection. Historical passes do not establish the new
plain-text artifact's live behavior. The
current-location command remains limited to one
canonical server-generated card in an existing one-to-one iMessage chat. The exact-target
plain-text reply command independently rejects whitespace-only or NUL-containing text and Boolean
values masquerading as numeric part zero; its one-send local Mac/Samsung acceptance passed on
2026-09-25. On 2026-09-20, the physical Samsung development client sent one captioned, 1,667-byte PDF
to an existing one-to-one iMessage chat; Mac Messages recorded exactly one sent/delivered message
(ROWID 76267) with the exact caption and one linked `application/pdf` attachment of 1,667 bytes.
Availability, one-to-one plain new-chat, and JPEG/PNG upload retain their own accepted gates; PDF,
optional captions, and exact part-zero replies require independent additional live capabilities.
Broad `private_api` and
`supports_imessage_text_with_attachment` remain false. Helper events, other attachment types, other
generic or unlisted Messages mutations, FaceTime, and public reinjection remain disconnected. A
complete Play-installed release has not been accepted; the selected local Play v79 checks above are
not blanket release acceptance.

This narrow admission does not rehabilitate the historical helper collection. FaceTime helpers,
older Messages builds, and every other Private API dylib remain excluded from packaging, LFS, and the
native manifest. Local historical copies may be retained only as ignored audit material below
`private-api/local-audit/`; they are not runtime inputs and must not be committed or shipped. Any new
helper or revision requires a new source, build, protocol, signing, entitlement, and process-boundary
review.

## Security remediation decision — 2026-10-02

This dated record supersedes the affected version decisions in the August record below. Installation
keeps lifecycle scripts disabled; the lockfile changes only the reviewed compatible dependency
branches and the explicit Electron patch. No forced audit fix or major framework migration is used.

| Dependency | Reviewed locked version | Reason |
| --- | --- | --- |
| Fastify | **5.12.5 exact** | Applies September request parsing, authentication-hook and denial-of-service fixes. |
| Engine.IO | **6.6.11** under Socket.IO 4.8.3 | Fixes protocol switching on an existing session before application authentication; the real transport regression checks malformed upgrades and normal polling-to-WebSocket upgrades. |
| fast-uri | **3.1.8 / 4.2.1** | Updates both compatible parser branches beyond the September malformed-URI fixes. |
| undici | **6.29.0 / 7.30.0** | Updates both build/test HTTP-client branches beyond the September security fixes. |
| brace-expansion | **1.1.21 / 2.1.7 / 5.0.12** | Patches every retained build-tool branch. |
| Electron | **42.11.10 exact** | September 30 patch in the existing supported major; package metadata and packaged-runtime verifier must agree. |
| jsqr | **1.4.0 exact, UI dev-only** | Independent decoder for the QR interoperability regression; it is not shipped in the UI bundle. |
| lean-qr | **2.7.4 exact, replaces uqr** | Zero-dependency MIT encoder keeps the existing UTF-8 byte payload, fixed level L, standard automatic mask and four-module quiet zone while meeting the UI size budget. The full encoder is used; the reduced-capability nano entry is excluded. |

Primary records: [Engine.IO protocol confusion advisory](https://github.com/socketio/socket.io/security/advisories/GHSA-2gc4-cqfq-p2gv),
[Fastify authentication-hook advisory](https://github.com/fastify/fastify/security/advisories/GHSA-p68q-wchp-6fh7),
[fast-uri malformed IPv6 advisory](https://github.com/fastify/fast-uri/security/advisories/GHSA-hrr3-gc8f-f4qj),
[fast-uri validation advisory](https://github.com/fastify/fast-uri/security/advisories/GHSA-jvvf-x445-j334),
and [Electron 42.11.10](https://releases.electronjs.org/release/v42.11.10).
(The move to Fastify 5.12.7 was made on 2026-10-23; see "Fastify 5.12.7" below. Fastify 5.12.8 and
`@fastify/multipart` 10.1.7 followed on 2026-11-05; see the section of that name.)

The QR replacement uses the [maintainer's documented byte-mode API](https://qr.davidje13.com/docs/)
and pins the reviewed npm tarball integrity in the lockfile. It has no lifecycle scripts or runtime
dependencies. The application imports only the full matrix generator, constructs SVG paths from
numeric cells, and never invokes its CLI, optional browser components, or image-export helpers.
Independent decoder checks cover ASCII, UTF-8, the 2,953-byte limit and rejection beyond it.

Electron 42 support ends **2026-10-20** on the [official schedule](https://releases.electronjs.org/schedule).
The patch does not replace the required supported-major migration before that deadline. Native
module rebuild, packaged runtime checks and the existing release pause remain separate gates.
(The migration to Electron 44.7.0 was made on 2026-10-11; see "Electron 44 upgrade" below. The move to
Electron 44.9.3 was made on 2026-10-23; see "Electron 44.9.3" below. The move to Electron 44.10.0 was
made on 2026-10-28; see "Electron 44.10.0" below.)
The Zod and build-tool major migrations below remain explicit compatibility holds;
no dated historical clean scan is evidence that a present dependency is unaffected.
(The move to Zod 4.5.4, which retired `zod-to-json-schema`, was made on 2026-10-15; see the direct
npm runtime matrix below.)
(The move to Zod 4.6.7 was made on 2026-10-23; see "Zod 4.6.7" below.)

### Retired build-tool exception — NPM-DEV-01 (2026-10-11)

NPM-DEV-01 waived one full-audit finding from 2026-10-02 until 2026-10-16:
[GHSA-ch52-4w7c-c8xp / CVE-2026-93748](https://github.com/advisories/GHSA-ch52-4w7c-c8xp) in
`http-cache-semantics` 4.2.0, reached only through electron-builder's download chain
(`@electron/get` 3.1.0 → `got` 11.8.6 → `cacheable-request` 7.0.4). The registry's audit data changed
around 2026-10-05, so the pinned waiver no longer matched. On 2026-10-11 it was retired by a
lockfile update instead of a renewal, and its code, policy file and audit fixture were deleted.
All of the packages below are development-only; the shipped application contains none of them.

- `http-cache-semantics` 4.2.0 → **4.3.0**, inside `cacheable-request`'s `^4.0.0`. 4.3.0 is outside the
  advisory's published range (`<= 4.2.0`), but the advisory is disputed upstream and the `max-stale`
  code is unchanged in 4.3.0. The HTTP cache stays dormant here: Got creates `cacheable-request` only
  for a truthy `cache` option, which neither electron-builder nor this repository supplies. Turning on
  an HTTP response cache for builder downloads needs a new review. If the advisory's range is
  widened, the full audit fails again; review it then.
- `source-map-js` 1.2.1 → **1.2.2**, inside `^1.2.1`: the patched release for
  [GHSA-68fv-2mgg-jv7q](https://github.com/advisories/GHSA-68fv-2mgg-jv7q) (high).
- The root `package.json` `overrides` pins `global-agent` to **4.1.3** (from 3.0.0). This removes
  `roarr`, the deprecated `boolean` 3.2.0 and `sprintf-js` 1.1.3, which has
  [GHSA-hp3w-g68c-fv3c](https://github.com/advisories/GHSA-hp3w-g68c-fv3c) (moderate) and no fixed
  release. Forcing a different major version needs its own review. This one is accepted because
  builder's `@electron/get` 3.1.0 loads global-agent only in `initializeProxy()`, which runs only when
  `ELECTRON_GET_USE_PROXY` is set, and the repository never sets it. Electron's own
  installer uses `@electron/get` 5, which does not depend on global-agent. **Owner:** Gator repository
  maintainer. **Follow-up:** remove the override when electron-builder moves to `@electron/get` 5
  (on 2026-10-11 only the 27.0 prereleases do).

Result on 2026-10-11 with npm 11.19.0: full audit 0, runtime audit 0, `npm ls --all` clean.

### Go toolchain migration — GO-MAINT-01 closed (2026-10-11)

On 2026-10-02 the Go 1.25.14 sidecar scan found no reachable vulnerabilities, so GO-MAINT-01 kept that
toolchain until 2026-10-16. On 2026-10-08 Go published 13 standard-library vulnerabilities that affect
Go 1.25.14 and are fixed only in Go 1.26.9 and 1.27.2; Go 1.25 no longer receives fixes. On 2026-10-11
`govulncheck` v1.6.0 reported nine of them as called by both RCS modules: [GO-2026-6603](https://pkg.go.dev/vuln/GO-2026-6603), [GO-2026-6605](https://pkg.go.dev/vuln/GO-2026-6605), [GO-2026-6607](https://pkg.go.dev/vuln/GO-2026-6607), [GO-2026-6608](https://pkg.go.dev/vuln/GO-2026-6608), [GO-2026-6610](https://pkg.go.dev/vuln/GO-2026-6610), [GO-2026-6611](https://pkg.go.dev/vuln/GO-2026-6611), [GO-2026-6612](https://pkg.go.dev/vuln/GO-2026-6612), [GO-2026-6613](https://pkg.go.dev/vuln/GO-2026-6613) and [GO-2026-6617](https://pkg.go.dev/vuln/GO-2026-6617). They are in
`net/http` (HTTP/1 and HTTP/2), `crypto/tls` and `net/textproto`; the five HTTP/2 issues also affect
`golang.org/x/net` before 0.60.0.

Both modules now declare **Go 1.26.9** and require `golang.org/x/net` **0.60.0**. `go get` raised the
companions that release needs: `golang.org/x/crypto` 0.55.0 → 0.57.0 (which also contains the SSH
fixes for GO-2026-6354 and GO-2026-6355), `golang.org/x/sys` 0.47.0 → 0.48.0 and `golang.org/x/text`
0.41.0 → 0.42.0. `go.mau.fi/mautrix-gmessages` stays at 0.2605.0. After the change `govulncheck`
reports no called vulnerabilities in either module. The only remaining finding is
[GO-2026-5932](https://pkg.go.dev/vuln/GO-2026-5932), the unmaintained `golang.org/x/crypto/openpgp`
package, which neither module imports and which has no fix.

gator-rcs was rebuilt with the manifest's recipe and `GOTOOLCHAIN=go1.26.9`, after the same recipe with
Go 1.25.14 had reproduced the previous binary byte for byte. Two independent builds are identical
(sha256 `4783f129…`, 16,943,874 bytes; the previous binary was 13,938,498 bytes, mostly because Go 1.26
writes a larger function table). In a throwaway sandbox the new binary reported its port, listened
only on 127.0.0.1, answered 401 without the bearer and 200 with it, had no `GET /session`, and exited
when its stdin closed, exactly like the previous binary.

**Owner:** Gator repository maintainer. **Follow-up:** Go 1.26 receives fixes until Go 1.28 is released
(expected February 2027). Move both modules to a supported release before then, and run `govulncheck`
on both retained Go modules at every weekly review.

### Go 1.26.10 — GO-2026-6809 (2026-10-23)

On 2026-10-23 `govulncheck` v1.6.0, run as `check:security` runs it, reported one called standard-library
vulnerability in both RCS modules on Go 1.26.9: [GO-2026-6809](https://pkg.go.dev/vuln/GO-2026-6809),
"Distrust compromised intermediate certificates in `crypto/x509`". It is fixed in Go 1.26.10, which was
released on 2026-10-19; the advisory followed on 2026-10-21. The reported traces reach
`x509.Certificate.Verify` from the sidecar's `http.Server.Serve` (`main.go:247`) and from the spike's
`main.go:209`. The owner approved the update for the release after 2.0.34.

Both modules now declare **Go 1.26.10**. No module requirement changed, and `go mod tidy -diff` reports
nothing. After the change `govulncheck` reports no called vulnerabilities in either module. The only
remaining finding is again [GO-2026-5932](https://pkg.go.dev/vuln/GO-2026-5932), the unmaintained
`golang.org/x/crypto/openpgp` package, which neither module imports and which has no fix. The
manifest's build command and the contributor docs now name Go 1.26.10 (the CI workflows that also
pinned it were retired on 2026-11-06).

gator-rcs was rebuilt with the manifest's recipe and `GOTOOLCHAIN=go1.26.10`, and two builds are
identical. There is no earlier Go 1.26.10 binary to calibrate against. The same recipe with Go 1.26.9
first reproduced the previous binary byte for byte, and the release owner rebuilds independently and
compares. Run the recipe with the pinned Go itself first on `PATH`: its build step sets `GOSUMDB=off`, under which the go command refuses to switch to another toolchain.

**Owner:** Gator repository maintainer. **Follow-up:** as for GO-MAINT-01. Go 1.26 receives fixes
until Go 1.28 is released (expected February 2027), and `govulncheck` runs on both retained Go modules
at every weekly review.

### Go 1.26.11 — GO-2026-6859 (2026-12-04)

`govulncheck` v1.6.0 reported GO-2026-6859 (standard library `net/http`), fixed in Go 1.26.11. Both
modules now declare **Go 1.26.11**, and the manifest's build command and the contributor docs name
it. In the same change `go.mau.fi/mautrix-gmessages` moved 0.2610.0 → 0.2611.0 and `golang.org/x/sys`
0.49.0 → 0.50.0, with the indirect modules `go get` selected. 0.2611 needed two source changes:
`UploadMedia` and `DownloadMedia` take a context, and `AuthData.MarshalJSON` now takes `CookiesLock`
itself, so the sidecar no longer holds that lock around `json.Marshal` (doing both deadlocks behind a
waiting writer; `TestBridgeSessionMarshallingSynchronizesCookieUpdates` caught it).

gator-rcs was rebuilt with the manifest's recipe and Go 1.26.11 first on `PATH`; two builds are
identical. `go vet`, `go test` and `govulncheck` pass for both modules. Not yet run against a paired
phone.

### Dependency update — 2026-12-04

Every direct npm dependency moved to its newest patch or minor release, and these majors moved:

| Package | From → to | Notes |
| --- | --- | --- |
| Electron | 44.10.0 → **45.6.1** | Node 24.23.0, Chromium 156, native-module ABI 150 (was 149). The package, the packager's `electronVersion` and the packaged-app verifier agree. The only sandboxed preload requires `electron` alone, so the removed preload shims (`events`, `timers`, `url`, `Buffer`) do not apply; Gator does not use `safeStorage`, `contentTracing` or screen capture. |
| TypeScript | 5.9.3 → **6.0.3** | The newest release TypeScript-ESLint accepts (`<6.1`). `ignoreDeprecations: "6.0"` keeps `baseUrl`, `downlevelIteration` and `moduleResolution: Node`, which TypeScript 7 removes; the UI now lists `types: ["node"]` because TypeScript 6 no longer loads every `@types` package. |
| Vite / React plugin | 7.3.8 → **8.4.1**, 5 → **6.3.1** | UI build passes. |
| Vitest / coverage-v8 | 4.1.12 → **5.1.2** | 1,371 UI tests pass. |
| `@testing-library/jest-dom` | 7 → **8.0.0** | |
| jsdom | 29.1.1 → **30.1.3** | Computed `font-weight: normal` now reads `400`; one test expectation changed. |

Root override `ws@8 → ^8.23.1` clears the remaining runtime advisory. `tar@7` is held at `^7.5.24`:
`tar` 8 is the only release that clears the `tar` advisories, but `node-gyp` 12 and 13 (used by
`@electron/rebuild` to compile `node-mac-contacts` and `node-mac-permissions`) depend on `tar` 7 and
fail to unpack the Electron headers with `tar` 8, which breaks `npm run package`. The full audit
therefore still reports the build-only `tar` advisories and the Electron Builder
`glob`/`minimatch` findings; none is in the runtime graph (`npm audit --omit=dev` is clean).

Not moved: **jsdom 31** (34 UI tests fail on its CSS changes), **TypeScript 7**
(TypeScript-ESLint cannot load it), **`@types/node` 26** (the runtime is Node 24) and **npm 12**.

### `golang.org/x/net` 0.62.0 — GO-2026-6860 and GO-2026-6866 (2026-11-02)

On 2026-10-28 `govulncheck` v1.6.0 reported [GO-2026-6860](https://pkg.go.dev/vuln/GO-2026-6860) and
[GO-2026-6866](https://pkg.go.dev/vuln/GO-2026-6866) in `golang.org/x/net/html` as present in both RCS
modules but not called by them. Both are fixed in `golang.org/x/net` 0.62.0. The owner approved the update
for the release after 2.0.43.

Both modules now require `golang.org/x/net` **0.62.0**. `go get` raised the companions that release needs:
`golang.org/x/crypto` 0.57.0 → 0.58.0, `golang.org/x/sys` 0.48.0 → 0.49.0 and `golang.org/x/text`
0.42.0 → 0.43.0. `go.mau.fi/mautrix-gmessages` stays at 0.2605.0. `go vet` and `go test` pass for the
sidecar, and the spike vets and builds.

gator-rcs was rebuilt with the manifest's recipe and the pinned Go 1.26.10 first on `PATH`. The same
recipe first reproduced the previous binary (`5b158861…`) byte for byte, and two builds of the new source
are identical (sha256 `57bb7de4…`, 16,980,354 bytes).

### Electron 44 upgrade (2026-10-11)

Electron 42 reaches end of support on 2026-10-20. Gator moved from 42.11.10 straight to **Electron
44.7.0** (Node 24.21.0, Chromium 152, native-module ABI 149), which is supported until **2027-03-02**;
Electron 43 would have ended on 2027-01-05. The server package, the packager's `electronVersion` and the
packaged-app verifier pin the same exact version (the shell's esbuild target, `node24`, is the Node
that Electron 44 embeds), and a root test checks that the package, the packager and the verifier agree. Electron 44 links ANGLE into
the framework, so `libEGL.dylib` and `libGLESv2.dylib` are no longer in the bundle and the verifier
no longer expects them. Its other breaking changes (the renderer clipboard API, login-item fields,
Unity, and a macOS 13 floor below Gator's own 15.0) touch nothing Gator uses. Electron 43 makes the
native folder picker open in Downloads when no folder is given, and macOS no longer reopens the last
folder used; this affects both features that use the shell's one `pick-folder` dialog, the Find My
key import and the Message Backup "Browse…" button. `better-sqlite3` loads
one Node-API prebuild under both Node and Electron, and `package:smoke` rebuilds the two Mac addons
(`node-mac-contacts`, `node-mac-permissions`) for ABI 149. Electron's installer still uses
`@electron/get` 5, so the global-agent override above does not apply to it. **Next forced upgrade:**
before 2027-03-02; Electron 46 changes `utilityProcess.kill()`, which Gator's stop paths use.

The repository maintainer reviews npm/Go registry versions, primary maintainer advisories and runtime
support dates weekly and before selecting any candidate. Record the date and result here, assign
follow-up deadlines, and keep Electron 44's 2027-03-02 support deadline visible. This responsibility does
not create a scheduled task or authorize production updates.

### Electron 44.9.3 (2026-10-23)

The full-graph `npm audit` started failing on Electron 44.7.0 with the high-severity
[GHSA-jr5w-w6x2-84p9](https://github.com/advisories/GHSA-jr5w-w6x2-84p9), published on 2026-10-23:
Electron releases of the 44 line before 44.9.1 lack the mitigation for compromised eMudhra
intermediate certificates. npm counts Electron as a development dependency, so the runtime gate stays
clean, but Electron is the runtime the packaged app ships and the daemon runs on, so the advisory
applies to Gator as shipped. Gator now pins **44.9.3** (Node 24.22.0, Chromium 152.0.7977.167,
native-module ABI 149, the same ABI as 44.7.0), the newest 44 release (published 2026-10-21). The
server package, the packager's `electronVersion`, the packaged-app verifier and its tests move
together, and the root test still checks that they agree. The lockfile changes Electron's own entry
in place and the server workspace's range, and nothing else. The same-ABI move keeps the
`better-sqlite3` Node-API prebuild and the two Mac addons' ABI unchanged.

The release notes from 44.7.1 to 44.9.3 have no breaking changes, and the fixes that touch Gator help
it: messages a `utilityProcess` posts just before it exits are delivered (44.8.0), `net.fetch` recovers
after Chromium's network service restarts (44.8.0), and Node 24.22.0 fixes `AbortSignal.any()` and
`Readable.toWeb()` cancellation and makes `child.kill()` on a child that never started return `false`.
The same eMudhra incident is GO-2026-6809 for the Go binaries (see "Go 1.26.10" above). 44.9.0's macOS
app-shim backport rewrote the native dialog and window code without changing ordinary windows, so the
first deploy's check opens one native confirmation sheet and the folder picker. The framework gains
one helper, `app_shim_loader`, which the packager signs without entitlements.

### esbuild replaces webpack and Babel for the Electron shell (2026-11-06)

Round 4 of the Nov 5 architecture review. The shell's two bundles (`dist/main.js`, `dist/preload.js`)
are built by `packages/server/scripts/build.mjs` with esbuild `^0.28.1` (the release the UI workspace
already pins): target `node24` (the Node that Electron 44 embeds), CommonJS output, no minification,
no source maps in production. The bundling rule is unchanged: every bare import stays a runtime
`require`, except the two workspace packages `@bluebubbles/admin-contract` and
`@bluebubbles/protocol`, whose TypeScript is compiled into the bundle. Removed from the server
package: webpack 5.110.2, webpack-cli, webpack-merge, webpack-node-externals, babel-loader,
`@babel/core`, both Babel presets, the four decorator and class-field plugins (the shell has no
decorators) and `@types/webpack-env`; the lockfile drops their subtree. The Babel 7 end-of-support
item in the holds below is closed by the removal. `npm run build:equivalence` (two builds
byte-identical) and `npm run package:smoke` (the packaged-app verifier) pass on the new build.

### mautrix-gmessages 0.2605.0 → 0.2610.0 (2026-11-06)

Round 3 of the Nov 5 architecture review. Upstream's monthly releases 0.2608, 0.2609 and 0.2610 bring,
in `libgm`, contexts and hard timeouts on every phone request, more automatic resyncing when the
connection stalls, handling of the phone's push-throttle state, retries for message acknowledgements,
streamed media downloads, re-pairing with existing cookies by tapping the emoji on the phone, and the
UUID-shaped temporary id the native app uses for sends. The "upgrade to 0.2608 first" note on 0.2608
was withdrawn by upstream (its stable-identifier migration was cancelled) and concerned the bridge's
database, which Gator does not use, so both modules moved straight to 0.2610.0. The companions the
graph requires: `go.mau.fi/util` 0.9.9 → 0.11.0, `golang.org/x/exp` (2026-10-14 snapshot) and
`google.golang.org/protobuf` 1.36.11 → 1.36.12. The sidecar port: every `libgm` call now takes a
context (a per-call deadline for requests; a background context for the connection the library keeps
open), the client is built with dial and TLS-handshake timeouts only (a response timeout would cut the
long poll), and media downloads are read with a 128 MiB ceiling. `govulncheck` v1.6.0 with the pinned
Go 1.26.10 reports 0 vulnerabilities affecting either module (only GO-2026-5932, `openpgp`, uncalled,
remains). gator-rcs was rebuilt with the manifest's recipe; two builds are identical
(sha256 `10b40f36…`, 14,177,266 bytes).

### Fastify 5.12.8 and @fastify/multipart 10.1.7 (2026-11-05)

Both were published on 2026-11-02 with denial-of-service fixes:
[GHSA-3qgw-9275-xf8w](https://github.com/fastify/fastify/security/advisories/GHSA-3qgw-9275-xf8w)
(Fastify: an uncaught exception on `handlerTimeout` with streams; the daemon never sets
`handlerTimeout`, so it was not reachable here) and
[GHSA-5849-5m6q-9632](https://github.com/fastify/fastify-multipart/security/advisories/GHSA-5849-5m6q-9632)
(`@fastify/multipart`: a malformed upload could hang the server; reachable on the authenticated
attachment upload routes). Gator pins **5.12.8 exact** and **10.1.7 exact**. `npm audit` still
reported zero runtime findings at the time, because the registry's advisory data lags GitHub by days.

### Fastify 5.12.7 (2026-10-23)

`npm audit --omit=dev` started failing on Fastify 5.12.5 with the low-severity
[header validation advisory](https://github.com/fastify/fastify/security/advisories/GHSA-389g-gv7q-r4x8):
from 5.12.2, header names listed in a `propertyNames` `enum` or `const` are not lowercased, so an allow- or
deny-list that names headers with capital letters never matches. Gator is not affected, because no route
validates header names with a schema, but the runtime audit gate must pass. 5.12.6 is the patched release;
Gator pins **5.12.7 exact**, which is the same code with its reported version corrected (5.12.6 still
reported 5.12.5). The other 5.12.6 backports (route-lookup method types, a set-cookie array copied rather
than stored, string-body decoding, child-logger levels, the content-type cache, `reply.mediaType` and
empty HTTP QUERY bodies) touch nothing Gator uses. The lockfile changes only Fastify's own entry.

### Vite 7.3.7 and Vitest 4.1.12 (2026-10-23)

The full-graph `npm audit` started failing on four advisories in build and test tools, published on
2026-10-20 and 2026-10-21:

- Vite 7.3.6 carries launch-editor code with two advisories:
  [GHSA-698v-4r3x-3vcv](https://github.com/advisories/GHSA-698v-4r3x-3vcv) (`%` is not escaped on
  Windows) and [GHSA-r825-w8mm-5pxw](https://github.com/advisories/GHSA-r825-w8mm-5pxw) (an editor
  flag can be read as a command). Both are in Vite's development server, which `vite build` does not
  start. 7.3.7 is the patched 7.x release.
- Vitest 4.1.11's `@vitest/mocker` has two advisories:
  [GHSA-qxg6-89mg-rqv8](https://github.com/advisories/GHSA-qxg6-89mg-rqv8) (code injection through
  unauthenticated mock registration) and
  [GHSA-xp26-3454-mjgp](https://github.com/advisories/GHSA-xp26-3454-mjgp) (a Windows path bypass of
  its redirect allowlist). 4.1.12 is the patched 4.x release, and `@vitest/coverage-v8` moves with it.

None of these packages ships in the app, but the build-tool rule above blocks a release on any
finding. The UI workspace now asks for Vite `^7.3.7`, Vitest `^4.1.12` and `@vitest/coverage-v8`
`^4.1.12`. The lockfile changes Vite's entry and the nine Vitest entries in place, and nothing else;
Vitest stays hoisted at the root, where `@testing-library/jest-dom` finds it. The Vite 7 and Vitest 4
compatibility hold below still applies.

### Zod 4.6.7 (2026-10-23)

Both `npm audit` gates started failing on Zod 4.5.4 with the high-severity
[GHSA-mrhx-c7xc-m3w5](https://github.com/advisories/GHSA-mrhx-c7xc-m3w5): validating an oversized
collection against a schema with a size limit can exhaust memory. The advisory was published on
2026-10-01, and on 2026-10-23 its affected range was widened to every release before 4.6.6. Zod is a
runtime dependency, because bbd bundles it into the daemon and checks incoming data with it, so the
runtime gate blocks a release until it is patched. 4.6.6 is the first patched release; Gator uses
4.6.7, the newest 4.6 patch (published 2026-10-12). bbd and admin-contract now require `^4.6.7`. The
lockfile changes Zod's own entry in place and the two workspace ranges, and nothing else; Zod stays
a single copy at the root.

The published API document changes in seven places, all in how Zod describes rules that were already
there: the email pattern is rewritten without lookaheads and accepts the same addresses (five places),
`pushEncryptionPreviousKeyExpiresAt` in the device response now shows its real `minimum` of 0
(`nonnegative()`) instead of the safe-integer bound, and the download-grant `url` gains
`"format": "starts_with"`. Validation itself is unchanged. The document digest pinned in
`packages/bbd/test/openapi.test.ts` was updated after a before-and-after `BBD_OPENAPI_DUMP` diff.

### fast-uri 3.1.9 and 4.2.3, undici 6.29.1 and 7.30.1 (2026-10-26)

Both `npm audit` gates started failing after the 2.0.35 checks on seven advisories that GitHub
published on 2026-10-23 between 21:36 and 22:14 UTC. npm's audit data did not report them yet when
the last 2.0.35 check ran at 22:55 UTC.

- fast-uri is a runtime dependency: bbd bundles four copies, through Fastify's schema compiler, its
  serializer and `ajv-formats`. [GHSA-w74x-v6f9-j3xg](https://github.com/advisories/GHSA-w74x-v6f9-j3xg)
  (moderate: a percent-encoded scheme is decoded, so `%6Aavascript:` reads as `javascript:`),
  [GHSA-wjr9-j795-jxcr](https://github.com/advisories/GHSA-wjr9-j795-jxcr) (moderate: host confusion
  through unchecked WHATWG host canonicalization),
  [GHSA-xhq7-xmqj-769h](https://github.com/advisories/GHSA-xhq7-xmqj-769h) (low: leading `..` segments
  of a relative reference are dropped) and
  [GHSA-333x-w4r6-6crp](https://github.com/advisories/GHSA-333x-w4r6-6crp) (low: a colon in the first
  segment of a suffix reference can turn into a scheme). 3.1.9 and 4.2.3 are the patched releases
  (published 2026-10-19).
- undici is a build and test tool only: jsdom for the UI unit tests, node-gyp, and `@electron/get`
  when a proxy is set. [GHSA-xjj6-f33q-929c](https://github.com/advisories/GHSA-xjj6-f33q-929c) (high: a
  response with too many content-encodings leaves an unhandled error that can crash the process),
  [GHSA-4qv8-2p9j-2685](https://github.com/advisories/GHSA-4qv8-2p9j-2685) (moderate: unbounded memory
  in the EventSource parser) and [GHSA-f72v-6w45-q472](https://github.com/advisories/GHSA-f72v-6w45-q472)
  (moderate, 7.x only: an upper-case algorithm name skips the Subresource Integrity check). 6.29.1 and
  7.30.1 are the patched releases (published 2026-10-15).

Outside input does not reach fast-uri in Gator. bbd validates requests and responses with Zod, no
Fastify route has a `schema`, and nothing calls `addSchema` or the compile helpers, so Fastify never
builds an Ajv or fast-json-stringify instance: fast-uri is loaded but never called. `ajv-formats` checks
`uri` with regular expressions, not with fast-uri. The runtime gate blocks a release all the same, so
the patch ships. No npm undici ships in the app: the daemon bundle has no undici module and `app.asar`
does not contain it.

Both fixed versions sit inside the ranges that are already asked for, so no `package.json` changes. The
lockfile changes the version, `resolved` and `integrity` of seven fast-uri entries and two undici
entries in place, and nothing else. Each new tarball matched its lockfile `integrity`, and a read-only
review of both diffs found only the fixes and a few small hardening backports: no new dependencies or
install scripts, and no new file, process or network access.

Follow-up (closed by Electron 44.10.0, pinned on 2026-10-28 and first shipped in 2.0.36, whose Node.js
bundles undici 7.30.1; see "Electron 44.10.0" below): the Node.js inside Electron 44.9.3 has its own
copy of undici behind the global `fetch`, and that copy still has the content-encodings code that
GHSA-xjj6-f33q-929c fixes. npm audit cannot see it, and only an Electron release with a patched Node
can fix it. bbd's global `fetch` reaches only fixed services (Google push and OAuth, Cloudflare, the
ACME directory and the local gator-rcs sidecar). Link previews, webhooks and Web Push use
`outboundRequest.ts`, which is built on `node:https`. Check the next Electron 44 releases for a Node
with undici 7.30.1 or later.

### Electron 44.10.0 (2026-10-28)

Electron 44.10.0 (published 2026-10-27) moves Electron's own Node.js from 24.22.0 to **24.22.1**, the
Node.js security release of 2026-10-21. It fixes the high-severity CVE-2026-111497
([Node.js October 2026 security releases](https://nodejs.org/en/blog/vulnerability/october-2026-security-releases)),
an out-of-bounds write in the Brotli decoder that can crash the process, disclose memory or possibly run
code. bbd runs on Electron's Node.js, and its link-preview proxy asks websites for Brotli
(`Accept-Encoding: gzip, deflate, br`) and decodes it with `node:zlib`, so a link to a hostile site in a
message could reach the decoder; Electron builds Node.js's own Brotli copy and does not patch it. npm
audit cannot see this, because the bug is in the runtime rather than in a package. Node.js 24.22.1 also
bundles undici 7.30.1, which closes the follow-up recorded above. The owner approved the update.

Gator now pins **44.10.0** (Node.js 24.22.1 with undici 7.30.1 and Brotli 1.2.0, Chromium
152.0.7977.169, native-module ABI 149, unchanged); the downloaded Electron reports these versions itself.
The same files move together as for 44.9.3, and the lockfile changes Electron's own entry in place and the
server workspace's range, and nothing else: 44.10.0 has the same dependencies as 44.9.3. The same-ABI
move keeps the `better-sqlite3` Node-API prebuild and the two Mac addons' ABI unchanged.

Two other changes in the release notes sit near Gator's startup. Helper processes now resolve
`app.asar` paths against the app bundle (electron/electron#55183); Gator archives only the shell's
JavaScript there and ships bbd outside it as an extra resource, unpacking only `*.node`. A
`utilityProcess` that exits while the app quits mid-launch now emits `exit` (#55273); the shell respawns
bbd only when no quit is in progress, and its respawn timer checks again. The package smoke test never
starts the app, so the first deploy's check opens a link preview and the native dialogs again.

### fork-ts-checker-webpack-plugin removed (2026-10-28)

The full-graph `npm audit` started failing after the 2.0.35 deploy with the low-severity
[GHSA-gcqx-w48m-w2h4](https://github.com/advisories/GHSA-gcqx-w48m-w2h4): `deepmerge`'s
`mergeObject()` allows prototype poisoning of the objects it returns, in deepmerge 4.2.0 to 4.3.1, and
no patched release exists (the newest deepmerge is 4.3.1, from 2023). GitHub published it on 2026-09-18,
but npm audit reported it only after 2026-10-26. The runtime gate stayed clean. deepmerge reached Gator
only through `fork-ts-checker-webpack-plugin`, which type-checked the shell during its webpack build.
It repeated the server package's `tsc --noEmit`, against the same `tsconfig.json`, which the full
check runs right before the build step. The owner chose removing the plugin over a time-bounded
exception. The lockfile drops it, deepmerge and 21 other build-only packages it alone used, and adds
nothing; the packaged app never contained any of them. The plugin was also the only type check inside
the packaging commands (`package:local-signed`, `package:smoke`, `dist`), so the server's `build`
script now runs that typecheck first: a type error in the shell still stops every production build,
including the signed release build.

### bplist-parser 0.5.0 (2026-11-08)

The owner chose this move in round 9 of the Nov 5 architecture plan. bplist-parser 0.3.2 read
integers with 32-bit operations: a 4-byte value of 2^31 or more came out negative, and an 8-byte value
kept only its low 32 bits, so 1,700,000,000,000 (a time in milliseconds) read as -807,049,216. 0.5.0
(published 2026-09-05) reads every integer exactly: a number within ±2^53, a `bigint` beyond that. It
has no dependencies, so the lockfile drops `big-integer` 1.6.52, changes bplist-parser's own entry and
bbd's spec (now exact), and nothing else. The daemon bundles the parser, so the only change to the
packaged app is the new parser code inside that bundle.

Every caller handles a `bigint` on purpose. The Find My cache snapshot (`findmy/decrypt/cache.ts`)
keeps it as exact decimal text; without that, one such value would have hidden the whole file. The four
chat.db readers and the Find My key and friend-location readers accept only checked numbers, strings or
data, so they skip a `bigint` like any other value they cannot use. The in-repo declaration
`src/types/bplist-parser.d.ts` keeps parse results `unknown`; TypeScript uses it instead of the
package's own `any` types.

0.5.0 still has no loop or repeated-reference limits, so chat.db plists keep going through the pre-walk
in `packages/bbd/src/data/imessage/boundedBplist.ts`. Two of its rules changed with the parser. It
requires the exact `bplist00` header and refuses a trailer number that needs more than 32 bits, because
0.5.0 reads all 64. And it refuses integers longer than 16 bytes, which Apple never writes: 0.5.0 builds
them one byte at a time as a `bigint`, so 250 references to one 32 KiB integer took 15 s on the
development Mac (52 ms with 0.3.2) while staying under the walk's copy limit. The 0.5.0 CommonJS build
also has read-only exports, so the Find My key test passes its parser to `FindMyKeyManager` instead of
patching the package.

## Direct dependency review — 2026-08-30

This is the historical August direct-dependency decision record, not an `npm outdated` transcript. Registry
metadata alone is insufficient: on this review date npm reported zero findings while official
maintainer advisories already placed the installed Fastify and multipart versions inside affected
ranges. A maintainer advisory, security policy, deprecation, archive notice, or supported-version
statement therefore takes precedence over a lagging registry audit.

### Changes applied by this review

| Dependency            |               Previous lock |                    Reviewed result | Reason                                                                                                                                                                                                                                                                             |
| --------------------- | --------------------------: | ---------------------------------: | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `fastify`             |                      5.11.2 |                   **5.12.1 exact** | The official advisory range includes every version below 5.12.1. The advisory prose names an older patch inconsistently, so the stricter machine-readable patched range controls.                                                                                                  |
| `@fastify/multipart`  |                       9.4.0 |                   **10.1.1 exact** | Two high-severity unauthenticated denial-of-service advisories affect versions below 10.1.1. The application uses bounded `request.parts()` rather than the documented `saveRequestFiles()` exploit path, but policy does not permit retaining an affected release.                |
| `@noble/ciphers`      |                       1.3.0 |                    **2.4.0 exact** | Upstream supports only 2.4.0 and later. The ESM v2 migration changes the reviewed dynamic import to the required `@noble/ciphers/chacha.js` subpath; Node 24 satisfies its engine floor.                                                                                           |
| Electron              |                      42.8.0 |                  **42.10.1 exact** | 42.10.1 is the latest patch in the already-approved 42 line. The verifier and packager use the same exact version.                                                                                                                                                                 |
| `@electron/asar`      |                       3.4.1 |                    **4.3.0 exact** | The current ESM-only release removes the default export and requires Node 22.12 or later, both compatible with this repository's Node 24 baseline. It also carries upstream archive-header, path, symlink, offset, and extraction hardening used directly by the package verifier. |
| UI Emotion packages   | direct runtime dependencies | **removed as direct dependencies** | No first-party source imports either package. The Babel plugin was already only a transitive implementation detail of Emotion; neither belongs in the application's direct runtime contract.                                                                                       |
| Go toolchain          |                      1.25.0 |                  **1.25.14 exact** | 1.25.14 is the current 1.25 patch and includes a `net/http` fix. Both RCS modules pin the patch; CI selects the main module's pin and byte-compares a rebuilt ARM64 sidecar with the retained payload.                                                                             |
| `golang.org/x/crypto` |                      0.51.0 |                   **0.55.0 exact** | GO-2026-6303 affects `x/crypto/ssh` before 0.55.0. The sidecar does not import that package, but the admitted module graph no longer retains the affected release.                                                                                                                 |

The relevant primary records are the [Fastify advisory](https://github.com/fastify/fastify/security/advisories/GHSA-w2qp-rph6-63g4),
the two multipart advisories ([temporary-file leak](https://github.com/fastify/fastify-multipart/security/advisories/GHSA-62qx-hpj5-j6hc)
and [aborted upload](https://github.com/fastify/fastify-multipart/security/advisories/GHSA-vmph-573x-85f6)),
the [noble-ciphers support policy](https://github.com/paulmillr/noble-ciphers/blob/main/SECURITY.md),
the [ASAR v4 migration](https://github.com/electron/asar/releases/tag/v4.0.0),
the [ASAR archive-hardening release](https://github.com/electron/asar/releases/tag/v4.2.1),
the [Electron support schedule](https://releases.electronjs.org/schedule),
the [Go release history](https://go.dev/doc/devel/release),
and the [GO-2026-6303 report](https://pkg.go.dev/vuln/GO-2026-6303).

### Direct npm runtime matrix

| Package or coordinated group                 | Reviewed lock state | Decision and platform/support boundary                                                                                                                                                                                                                                                                                                                                         |
| -------------------------------------------- | ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Internal `@bluebubbles/*` workspaces         | Local 2.0.15        | Keep local workspace links; version all workspaces together.                                                                                                                                                                                                                                                                                                                   |
| Fastify + multipart                          | 5.12.1 / 10.1.1     | Current patched releases; keep exact until the deferred upload/real-socket aggregate gate passes.                                                                                                                                                                                                                                                                              |
| `@noble/ciphers`                             | 2.4.0               | Current supported release; keep exact because it decrypts version-sensitive Find My cache material.                                                                                                                                                                                                                                                                            |
| `better-sqlite3` + Drizzle                   | 13.0.3 / 0.45.2     | Current stable lines. Keep SQLite exact because native rebuild, load, architecture, signing, and packaging are one reviewed set; do not adopt Drizzle 1.0 release candidates.                                                                                                                                                                                                  |
| `node-mac-contacts` + `node-mac-permissions` | 1.7.2 / 2.5.0       | Latest releases and exact-pinned. They are Darwin native wrappers; retain target-Mac load, entitlement, usage-description, signature, and packaging evidence.                                                                                                                                                                                                                  |
| `bplist-parser`                              | 0.5.0               | Exact pin, moved from 0.3.2 on 2026-11-08 (see the section above). It reads integers exactly and returns a `bigint` beyond ±2^53, which every caller handles. It still has no loop or repeated-reference limits, so chat.db plists keep going through the pre-walk in `boundedBplist.ts`.                                                                                         |
| `jpeg-js` + `pngjs`                          | 0.4.4 / 7.0.0       | Latest releases, exact-pinned on 2026-11-08 and kept after that day's `sips` comparison (it accepted every broken file the validator refuses). Keep the hostile-input byte, dimension, decode, and timeout limits. The JPEG memory limit comes from the pixel cap (27 bytes per pixel plus 16 MiB), so every valid group-photo JPEG within the cap decodes; link previews, fetched automatically for messages, keep their own 64 MiB limit.                                |
| `plist`                                      | 5.0.0               | Current direct release. The named-export ESM migration preserves binary/XML-only Find My admission, covers XML key/cache `<data>` values, and exercises launch-agent/package metadata parse/build fixtures. Version 5 removes the prior exponential nested-dictionary parse path; Electron-builder-owned transitive 3.x copies remain isolated from these first-party parsers. |
| Socket.IO server + client                    | 4.8.3 / 4.8.3       | Current and aligned. The lock also resolves patched `socket.io-parser`, Engine.IO, and `ws` versions.                                                                                                                                                                                                                                                                          |
| Zod                                          | 4.6.7               | One copy shared by bbd and admin-contract (moved from 3.25.76 on 2026-10-15, and to 4.6.7 on 2026-10-23). bbd builds its OpenAPI document with Zod's own `z.toJSONSchema`, so the archived `zod-to-json-schema` converter is removed. The move is not identical; the validation corpus and OpenAPI document were diffed before and after it, and each difference was reviewed: `.int()` fields refuse whole numbers of 2^53 or more, numbers refuse Infinity and -Infinity, string length limits count code points (an emoji counts once) except on three saved fields the server re-checks in UTF-16 units, 400 messages use Zod 4's issue codes and wording, and the document gained format patterns and safe-integer bounds. |
| React + React DOM                            | 19.2.8 / 19.2.8     | Current stable patch; keep aligned.                                                                                                                                                                                                                                                                                                                                            |
| Redux Toolkit + React Redux                  | 2.12.0 / 9.3.0      | Current supported releases; migration is complete.                                                                                                                                                                                                                                                                                                                             |
| Mantine core/hooks/notifications             | 9.9.0               | Moved 7.17.8 → 9.9.0 on 2026-12-04; the UI suite passes. Not yet checked by eye in the packaged app.                                                                                                                                                                                                                                                                           |
| `uqr`                                        | 0.1.3               | Zero-dependency MIT encoder. The UI passes explicit UTF-8 bytes with level L, no border, and no error-correction boost so the connection QR keeps its reviewed byte-mode behavior.                                                                                                                                                                                             |

`react-icons` is no longer a runtime dependency. The 46 glyphs actually used by the dashboard are
static symbols in `packages/ui/index.html`: 36 rendered through one small local component and 10 used
by navigation. Exact source families and license attribution are retained in
`docs/UI_ICON_PROVENANCE.md`, and the complete notices ship in
`packages/server/appResources/THIRD_PARTY_NOTICES.txt`.

The lock holds a single Zod, 4.6.7, at the root. bbd and admin-contract require `^4.6.7`, and the
development-only ESLint React plugin accepts Zod 3 or 4, so all three share that copy. It is a
production dependency, not a development-only one: bbd bundles it into the daemon build
(`packages/bbd/scripts/build.mjs`).

### Direct developer/build matrix

| Tool group                              | Reviewed state                                                                            | Decision                                                                                                                                                                                                                                                                          |
| --------------------------------------- | ----------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| ESLint / TypeScript-ESLint / Prettier   | ESLint 10.9.1, TypeScript-ESLint 8.68.0, Prettier 3.9.6                                   | Current supported flat-config stack, centrally owned by the root. ESLint 9 is registry-deprecated; the React/import/accessibility successors used here declare ESLint 10 support. Formatter execution stays separate from ESLint.                                                 |
| TypeScript                              | 6.0.3 exact in every compiling workspace                                                  | Keep one compiler version until a separately reviewed language/toolchain migration. Root ownership is development-only.                                                                                                                                                           |
| SQLite/DOM type-test adapters           | `@types/better-sqlite3` 9.6.0, `@testing-library/jest-dom` 8.0.0                          | Current direct releases. The SQLite declaration update preserves the package's current API shape; jest-dom 7's Node and DOM-library floors are satisfied by Node 24 and Testing Library DOM 10. Keep both behind workspace typecheck and focused UI behavior tests.               |
| Electron shell bundler                  | esbuild `^0.28.1` (the release the UI workspace pins)                                     | Replaced Babel 7 + webpack 5 on 2026-11-06 (see "esbuild replaces webpack and Babel" above); one bundler now serves the shell and the dashboard. |
| Electron packaging                      | `@electron/asar` 4.3.0, Electron Builder 26.15.3, notarize 3.1.1, rebuild 4.2.0           | Current resolved releases. The direct ASAR parser is exact-pinned because the release verifier consumes archive metadata and extracted content; keep the group coordinated with native and signing verification.                                                                  |
| Vite/Vitest/browser tools               | Vite 8, Terser 5.51.2, React plugin 6.3.1, Vitest 5, Playwright 1                         | Compatibility hold. Vite 8 replaces Rollup/esbuild internals with Rolldown/Oxc and deprecates the current `manualChunks` function; React plugin 6 belongs to that migration. Upgrade together only with bundle-equivalence, browser, accessibility, and packaged UI evidence.     |
| jsdom                                   | 30.1.3                                                                                    | Compatibility hold, not a supported-current claim. Version 30 changes computed-style behavior as well as its Node floor. Node 24.19.0 satisfies that floor, but the upgrade waits for a clean UI behavior baseline so DOM-semantic differences are reviewable.                    |
| Repository hooks and verifier utilities | Husky 9.1.7, lint-staged 17.4.1, parse5 8.0.1, picomatch 4.0.7, YAML 2.9.0                | Current resolved releases. Keep the parsers and matcher coordinated with the bounded release/package verifiers that consume them.                                                                                                                                                 |
| Local process orchestration             | concurrently 7.6.0                                                                        | Development-only supported hold. Its newer majors provide no shipped-runtime benefit; move only with local dual-process startup, signal forwarding, child-exit, and shutdown evidence.                                                                                            |
| Node ambient types                      | Node 24                                                                                   | Matches the repository runtime family. Move only with the supported runtime and clean-install/build matrix.                                                                                                                                                                |

Prettier's automatic gate is deliberately limited to the root/shared lint and formatting
configuration plus the main-process build script (`packages/server/scripts/build.mjs`). The one root policy remains the
default when a maintainer explicitly formats another file, but this remediation does not normalize
the existing product, test, or specialized release-script trees: doing so would bury substantive
changes in an unrelated repository-wide whitespace and quote rewrite.

Electron Builder's current graph still carries nested `@electron/asar` 3.4.1 through
`app-builder-lib`, `@electron/universal`, and `electron-winstaller`; its packaging utilities also
retain deprecated `glob` 7, `inflight` 1, and `rimraf` 2 transitively. These are neither
direct dependencies nor vulnerability exceptions, and overriding CommonJS consumers to the ESM-only
ASAR 4 release would be unsafe. The direct verifier nevertheless uses ASAR 4.3.0. Revisit the residue
when Electron Builder adopts ASAR 4, and then update the verifier's archive-range policy if the new
packer emits multiple identical files at one deduplicated offset.

### Direct Go module matrix

| Module or group               | Reviewed state           | Decision                                                                                                                                                                               |
| ----------------------------- | ------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Go toolchain                  | 1.26.10 in both modules  | Current Go 1.26 patch, required for GO-2026-6809 (see "Go 1.26.10 — GO-2026-6809" above). Go 1.26 receives fixes until Go 1.28 is released.                                            |
| `github.com/google/uuid`      | 1.6.0 in both modules    | Current; keep.                                                                                                                                                                         |
| `github.com/rs/zerolog`       | 1.35.1 in both modules   | Current; its Go floor is satisfied by the declared Go 1.26 baseline.                                                                                                                   |
| `go.mau.fi/mautrix-gmessages` | 0.2611.0 in both modules | Current monthly release (moved 2026-12-04, see below). Move both modules together; Dependabot watches `gomod`; verify with the step 10 RCS sends after every bump. |
| `golang.org/x/sys`            | 0.49.0                   | Tidy-required companion to the admitted `x/crypto` release; the direct Darwin session-file calls remain covered by sidecar tests and vet.                                              |
| `x/text`, `x/net`, `x/crypto` | 0.43.0 / 0.62.0 / 0.58.0 | Both module graphs use the coordinated releases required by `x/net` 0.62.0 (GO-2026-6860, GO-2026-6866); GO-2026-6303 no longer applies to the retained module version.                |

### Explicit support holds

These are support decisions, not vulnerability waivers. A newly affected version is upgraded or
removed immediately under the zero-exception security policy above.

- **Electron:** the Electron 42 hold closed on 2026-10-11 with the move to Electron 44.7.0 (see
  "Electron 44 upgrade" above); Gator pinned 44.10.0 from 2026-10-28 and moved to 45.6.1 on 2026-12-04 (see "Dependency update — 2026-12-04" above); do not release an
  unsupported Electron line.
- **Babel 7 and webpack 5:** removed from the shell build on 2026-11-06 (esbuild replaced them), so
  the Babel 7 end-of-support deadline no longer applies.
- **TypeScript 6.0.3 (moved from 5.9.3 on 2026-12-04):** the current
  TypeScript-ESLint peer range accepts TypeScript only below 6.1,
  while TypeScript 7.0 ships no programmatic API and directs tools such as TypeScript-ESLint to the
  TypeScript 6 compatibility package. The deprecated options silenced with
  `ignoreDeprecations: "6.0"` must be migrated before TypeScript 7.
- **jsdom 30.1.3:** jsdom 31 changes computed styles enough to fail 33 UI tests (re-tried on Mantine 9); move it as its own
  change.
- **Mantine 9.9.0:** moved from 7.17.8 on 2026-12-04. Tests needed three changes: a `document.fonts`
  stub, `hideDetached` off in the test theme (jsdom lays nothing out), and the menu highlight rule
  now keys on `:hover`, `:focus` and `[data-menu-active]` because 9 dropped `data-hovered`. An
  `Alert` now honours an explicit `role`, so the desktop-only notice is a `status` as written.
  The UI bundle budget check was removed with it (owner decision).

Primary migration records:
[TypeScript 7 API transition](https://devblogs.microsoft.com/typescript/announcing-typescript-7-0/),
[Vite 8 release](https://vite.dev/blog/announcing-vite8),
[Vite 8 migration guide](https://vite.dev/guide/migration), and
[jsdom 30 release notes](https://github.com/jsdom/jsdom/releases/tag/30.0.0).

`npm outdated --workspaces --json` returning status 1 means updates exist; it is inventory evidence,
not an install failure. No hold above can override a maintainer security advisory.

## Responding to a failure

Patch or remove the dependency in a small, reviewable change, regenerate the lockfile on the pinned
Node/npm toolchain, and rerun the root checks. Keep runtime and full-graph findings distinct in the
review so a clean runtime report cannot hide a compromised build tool, or vice versa.
