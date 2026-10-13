# Build and version reproducibility

Gator treats version preparation and artifact creation as separate operations. Ordinary builds do
not edit package manifests, and every packaging command in this repository remains nonpublishing.
The reviewed build toolchain is Node 24.19.0 with npm 11.19.0, pinned by `.nvmrc` and
`packageManager`; run `corepack enable npm` and `corepack install` before the locked install.

## Prepare a release version

Run the explicit version command once, review its complete diff, then commit and tag that version
before producing a release candidate:

```bash
npm run release:version -- 2.0.16
git diff -- package.json package-lock.json packages/*/package.json
```

The command updates the six reviewed workspace manifests and their lockfile entries in lockstep. It
does not build, sign, tag, or publish. Conversely, `npm run build`, `npm run package:smoke`, and
`npm run build:equivalence` never call the version command.

Release artifacts must come from a clean, reviewed commit. Local release commands remain disabled.
The manual production-candidate workflow accepts only a protected `vX.Y.Z` tag whose commit is
reachable from the protected default branch, then repeats the version/commit checks before signing.
This document does not authorize dispatching that workflow, publishing its draft, or deploying it.

## Embedded artifact metadata

Electron Builder runs `packages/server/scripts/build-metadata.js` in its `afterPack` phase, before
signing. It writes this file inside the unpacked application:

```text
Gator.app/Contents/Resources/gator-build-metadata.json
```

The file is then covered by the application's outer resource seal. Its schema contains only:

- the package version, validated across all reviewed workspace manifests and `package-lock.json`;
- the full Git commit object ID;
- whether nonignored tracked or untracked source files differed from that commit at packaging time;
- the ARM64 target architecture (`arm64`);
- the exact build Node version, validated against `.nvmrc`;
- the exact Electron version, validated between the server manifest and Electron Builder config;
  and
- a canonical UTC build time and whether it came from the clock or `SOURCE_DATE_EPOCH`.

It never records the checkout path, user name, home directory, branch name, arbitrary environment
variables, signing identity, or credentials. When `SOURCE_DATE_EPOCH` is supplied, its integer Unix
seconds are converted to a canonical ISO timestamp. Otherwise, wall-clock time is truncated to whole
seconds. The hook writes one canonical JSON layout so formatting drift cannot be mistaken for an
allowed timestamp difference.

## Prove two unpacked builds are equivalent

From a clean checkout using the reviewed Node version and locked dependencies, run:

```bash
node node_modules/electron/install.js  # once after npm ci: the package verifier runs Electron's
                                       # own app, which npm ci never downloads
npm run build:equivalence
```

The proof performs these bounded steps:

1. Refuse a dirty tracked or untracked worktree.
2. Resolve the full commit and use its commit timestamp as one fixed `SOURCE_DATE_EPOCH`.
3. Remove only the reviewed generated `packages/server/releases/mac-arm64/Gator.app` path before
   each attempt, preventing an old or first-attempt app from being reused.
4. Run the existing `npm run package:smoke` command exactly twice. That command produces an unpacked
   ARM64 application with ad-hoc signing and explicit `--publish never`.
5. Recheck the clean worktree and `HEAD`, then require each app's embedded version, commit, clean
   source state, architecture, toolchain, timestamp, and timestamp source to match the reviewed
   inputs.
6. Copy each fresh `Gator.app` into a private temporary directory, build deterministic,
   path-relative manifests, and compare them.

The reviewed native-add-on rebuild explicitly targets Darwin ARM64 and limits the rebuild to
`node-mac-contacts` and `node-mac-permissions`. It sets `ZERO_AR_DATE=1` and passes `-S` to the macOS
linker, removing debug-symbol object timestamps while retaining the runtime code, exported symbols,
and the `LC_UUID` load command required by current macOS. Apple's linker derives that UUID from the
linked content; identical same-path inputs produce identical addon bytes and UUIDs. Every packaging
entry point runs that rebuild once before Electron Builder, whose own duplicate dependency rebuild is
disabled so it cannot replace the reviewed outputs with newly linked bytes. The package verifier both
requires `LC_UUID` and loads all four packaged addon copies with the matching Electron runtime. The
release-workflow guard pins that ordering for the production path.

The manifests hash every regular file's contents, record explicit symlink targets, and compare file
types and permission modes. They intentionally ignore filesystem modification times and ownership,
which describe the build host rather than artifact content. The comparator normalizes only the
declared `buildTime` value inside `gator-build-metadata.json`; version, commit, architecture,
clean-source state, toolchain, build-time source, canonical JSON formatting, all other file bytes,
and every contained symlink target must match exactly.

On success, the command prints the commit, file count, and SHA-256 of the normalized manifest. It
does not retain the two temporary applications. Comparison failures report only differing relative
paths, not checkout or temporary host paths. The underlying build tools still print their own
diagnostics before the proof's summary.

To compare two already-created unpacked applications without running builds:

```bash
node scripts/build-equivalence.mjs compare /path/to/first/Gator.app /path/to/second/Gator.app
```

## Why DMG bytes are not compared

DMG containers, Developer ID signatures, notarization tickets, and filesystem metadata can contain
legitimate timestamps or layout differences. Requiring their outer bytes to match would confuse
container nondeterminism with application-content drift. The repository therefore compares the
complete unpacked application produced by the fixed-time, nonpublishing smoke path. Production
signature, app and DMG notarization/stapling, Gatekeeper, native-manifest, fixed release checksums,
CycloneDX dependency SBOM, and GitHub attestations remain separate release gates documented in
[OPERATOR_RUNBOOK.md](OPERATOR_RUNBOOK.md#release-verification-checklist). The final workflow hashes
only after notarization has made its last byte change; `SHA256SUMS` binds the exact DMG, embedded
build metadata, final native-binary manifest, dependency SBOM, release-evidence manifest, and the
deterministic `gator-rcs-corresponding-source.tar.gz` asset. That source asset contains only the
shipped sidecar module's allowlisted source plus vendored Go dependencies and a canonical inventory;
the release job rebuilds it with network access disabled and requires a byte match with the tracked
pre-sign sidecar before signing credentials are imported.

Gator's artifact and reproducibility-proof surface is ARM64-only. The built-in two-build proof uses
`package:smoke`, and the explicit `compare` form above is likewise intended for two unpacked ARM64
applications. Architecture metadata remains part of the comparison so a mismatched artifact fails
instead of being treated as equivalent.

Both attempts intentionally use the same clean checkout, locked dependency tree, account, and build
host. A pass proves local repeatability under those fixed inputs; it does not prove cross-checkout or
cross-host reproducibility. Independent CI hosts remain the appropriate place to collect that wider
evidence. The proof also covers only the ad-hoc `package:smoke` path: an app built with
`npm run package:local-signed` is never one of the compared builds.
