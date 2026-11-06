# Gator Local Release Plan — Paused

> **Created:** 2026-09-12
> **Rewritten by owner decision:** 2026-09-18
> **Status:** **PAUSED — 0 of 4 release gates complete. Release work is not the current task.**
> **Scope:** A future production macOS package built, signed, and notarized on the owner's Mac, plus
> a future Android App Bundle built locally and uploaded manually through Google Play Console.

## Owner decision and boundaries

- Production artifacts will be built on the owner's Mac. GitHub-hosted builds are not required.
- Uploading is a separate, manual owner action. A build command must never publish automatically.
- The Android bundle will be uploaded in the Google Play website. Automated EAS or GitHub
  submission is not required.
- GitHub Actions may remain as optional reference or verification tooling, but GitHub branch rules,
  protected environments, hosted attestations, and hosted release runs are not release gates.
- This plan is intentionally paused. Do not build, sign, notarize, upload, or change release
  credentials until the owner explicitly resumes release work.
- These four release gates do not count against the completed remediation plan.

## Purpose and ownership

This plan retains the historical IDs `REL-01`, `CI-03`, `REL-02`, and `RELEASE-05` so existing links
and evidence remain understandable. It replaces their old GitHub-centered acceptance criteria with
local-build and manual-upload criteria.

The server repository owns the macOS release. The React Native repository remains the authority for
the Android app and its release history:

- [`../../bluebubbles-rn/docs/RELEASE_PLAN.md`](../../bluebubbles-rn/docs/RELEASE_PLAN.md)
- [`../../bluebubbles-rn/RELEASE_CHECKLIST.md`](../../bluebubbles-rn/RELEASE_CHECKLIST.md)

Supporting macOS procedures:

- [`docs/OPERATOR_RUNBOOK.md`](docs/OPERATOR_RUNBOOK.md)
- [`docs/BUILD_REPRODUCIBILITY.md`](docs/BUILD_REPRODUCIBILITY.md)
- [`docs/LIVE_SECURITY_VALIDATION_2026-09-10.md`](docs/LIVE_SECURITY_VALIDATION_2026-09-10.md)

## Feature boundary

The Private API helper and its dependent features are not permanently abandoned. Their safe
restoration is tracked in
[`POST_REMEDIATION_PLAN_2026-09-18.md`](docs/archive/POST_REMEDIATION_PLAN_2026-09-18.md). The exact feature list
for a production release must be written only after that work establishes what the candidate really
supports. Release notes must not claim either that those features work or that they are permanently
retired without fresh candidate evidence and an owner decision.

## Release order when this plan is resumed

1. Choose clean, reviewed commits in both repositories and record their exact commit IDs.
2. Complete the local verification gate on those exact commits.
3. Produce and verify the locally signed and notarized macOS candidate.
4. Produce and verify the locally signed Android App Bundle (`.aab`).
5. Save checksums and release evidence beside the exact artifacts.
6. Manually distribute the macOS artifact and manually upload the Android bundle to Google Play
   Internal Testing. Promotion beyond Internal Testing is a later owner decision.

No ordinary `master` update, development build, ad-hoc-signed package, Apple Development-signed
local package, or debug-signed Android bundle is a production release.

## Release gates

### [ ] REL-01 — Keep local production release explicit and non-publishing

When resumed:

- Keep ordinary development builds and source updates unable to publish.
- Add one supported local production command for macOS. It must start from a clean, recorded commit,
  use an explicit version, build with `--publish never`, and stop on any failed prerequisite.
- Require a separate, visible owner action to distribute an artifact.
- Keep production credentials outside the repository and out of build logs.
- Preserve the existing fail-closed behavior until the supported local command exists.

**Done when:** an ordinary build or `master` update cannot publish anything; the explicit local
production command creates only local candidate files; a failed check produces no
production-labelled artifact; and distribution still requires a separate manual action.

**Current state:** paused. `npm run release` intentionally stops, which is the safe behavior. The
existing `npm run build` and packaging-smoke commands are development/ad-hoc paths, and
`npm run package:local-signed` is a local Apple Development-signed path; none of them is a
production release command.

### [ ] CI-03 — Verify the exact local candidates

When resumed:

- Run the repository's required checks against the same clean commit used to build each candidate.
- Use the repository-pinned Node version and locked dependencies.
- For the server, cover the existing workspace checks, secret scan, native-artifact checks, package
  verifier, and the small release smoke set required by the operator runbook.
- For Android, run the React Native release preflight, type/lint checks required by its release
  checklist, and the existing bundle artifact guard against the final `.aab`.
- Save a short local record containing commit IDs, versions, tool versions, checks run, results, and
  artifact hashes.

This gate does not require GitHub branch protection or a hosted CI run. Local evidence for the exact
candidate is the authority.

**Done when:** all required checks pass on the exact clean commits and the saved record identifies
the exact artifacts they verified. A deliberately broken candidate must be rejected by the relevant
artifact guard before release work is considered complete.

**Current state:** paused. Repository checks and much of the verification machinery already exist;
the future work is to connect them to the supported local release commands and preserve the results.

### [ ] REL-02 — Build, sign, notarize, and verify macOS locally

When resumed:

- Turn the secure signing stages already represented in the repository into a supported local
  wrapper instead of relying on the GitHub workflow.
- Import the Developer ID certificate and notarization key only into a temporary, auto-locking
  Keychain. Use a random password, select the exact certificate, grant no broad signing access,
  restore the original Keychain search list, and remove temporary credentials on success or failure.
- Build ARM64 with the hardened runtime and minimum required entitlements; sign the app and DMG;
  notarize and staple both as required.
- Run the production package verifier and validate the signature, Team ID, Gatekeeper acceptance,
  notarization ticket, sealed native manifest, exact native payload paths and hashes, and
  corresponding RCS source.
- Install the candidate through the trusted installer and complete only the exact-candidate checks
  carried by `SEC-13`, `PKG-06`, and `LIVE-01`.
- Keep the installed app root-owned and non-writable by the service account.

**Done when:** `codesign --verify --deep --strict --verbose=2`, Gatekeeper assessment, and stapler
validation pass on the final local artifact; changing a byte invalidates verification; temporary
credentials are gone; the trusted installer accepts the unchanged artifact; and the required
exact-candidate runtime checks pass.

**Current state:** paused. The repository has the signing, notarization, verification, evidence, and
installer building blocks, but it does not yet have a supported local production wrapper. No current
ad-hoc or Apple Development-signed local package satisfies this gate.

**October 2 correction:** the previously listed deterministic helper re-signing/hash-mismatch blocker
is already resolved in committed code. Native admission authenticates the reviewed source artifact,
canonical source-to-final content proof, Developer-ID signer and final artifact identity; the shell
passes the verified final digest to the daemon injector. The independent package verifier recomputes
the transformation proof. Keep these checks, and verify them against the actual production candidate
when release work resumes. Unit/development-package verification does not establish Developer-ID
signing, notarization or physical acceptance of a production release.

### [ ] RELEASE-05 — Produce local evidence and distribute manually

#### macOS evidence

When resumed, keep these files together for the exact final candidate:

- signed and notarized DMG;
- SHA-256 checksums;
- CycloneDX software bill of materials (SBOM—a dependency inventory);
- signed-native manifest and build metadata;
- release-evidence record; and
- corresponding RCS source archive required by the project's licence obligations.

A GitHub attestation is optional and is not required for a locally produced release.

#### Android local build and manual Google Play upload

When resumed:

- Build from a clean, isolated React Native worktree using its pinned Node version.
- Generate the native Android project with Expo prebuild using the real Firebase configuration,
  Maps key, and intended CPU architecture.
- Configure a locally controlled version name and a `versionCode` greater than the highest code
  already accepted by Google Play.
- Sign the release bundle with the registered Play upload key, stored outside Git. Verify the
  signing-certificate fingerprint before upload.
- Build the release `.aab` locally with Gradle, run the existing artifact guard, and record its
  SHA-256 hash.
- Upload that exact `.aab` manually in Google Play Console, beginning with Internal Testing. Review
  Google's warnings and release notes before manually starting the rollout.
- Do not run `eas build`, `eas submit`, or a GitHub build as part of this owner-selected path.

The generated Android project currently signs a direct release build with a debug key and starts at
an unusable low `versionCode`; therefore, running Gradle directly today does **not** produce a
Play-ready bundle. The future local release implementation must add safe upload-key signing and
local version control first. If the existing registered upload key cannot be recovered securely, the
owner must request an upload-key reset in Google Play before a locally generated replacement can be
used.

**Done when:** both final artifacts have verified signatures and hashes; macOS evidence is complete;
the Android bundle has the expected package ID, higher version code, registered upload certificate,
and artifact-guard result; and only the owner manually distributes/uploads the exact verified files.

**Current state:** paused. The Android repository has useful release checks, but its existing release
runner depends on EAS for versioning/signing data and submission. A fully local/manual path still
needs to be implemented and verified before use.

## Inputs needed only when release work resumes

- Clean, reviewed and committed source in both repositories.
- Apple Developer ID and notarization credentials for the macOS candidate.
- The registered Google Play upload key, or an owner-approved Play upload-key reset.
- Final local version numbers and release notes based on the completed feature set.
- An explicit owner decision to resume this plan and, later, a separate decision to upload or
  distribute each artifact.

None of these inputs blocks current non-release work because this plan is paused.

## Historical note

The previous version of this file centered the four gates on GitHub Actions, protected hosting
settings, and hosted attestations. That history remains available in Git. Existing hosted workflows
may remain fail-closed and may be reused as implementation references, but their execution and
hosting configuration are no longer requirements for this local-release plan.
