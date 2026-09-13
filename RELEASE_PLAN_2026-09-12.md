# Gator Release Plan

> **Created:** 2026-09-12
> **Status:** 0 of 3 release gates are complete. Their repository-owned source is complete; hosted
> enforcement, trusted Apple signing, and final release evidence remain.
> **Scope:** Production publishing controls, enforced continuous integration, and trusted macOS
> signing/notarization.

## Purpose and ownership

This plan owns `REL-01`, `REL-02`, and `CI-03`, moved from
[`REMEDIATION_PLAN_2026-08-03.md`](REMEDIATION_PLAN_2026-08-03.md) on 2026-09-12. They remain
mandatory before publishing a production release, but they no longer count toward remediation-plan
completion. Their IDs are unchanged so historical evidence and cross-references remain valid.

`PKG-06` and `RELEASE-05` remain in the remediation plan because they were not part of this move.
Coordinate their artifact-provenance and final-workflow evidence with this plan rather than claiming
either plan independently proves a releasable package.

Supporting procedures:

- [`docs/OPERATOR_RUNBOOK.md`](docs/OPERATOR_RUNBOOK.md) — release execution and recovery checklist.
- [`docs/BUILD_REPRODUCIBILITY.md`](docs/BUILD_REPRODUCIBILITY.md) — reproducible-build requirements.
- [`docs/LIVE_SECURITY_VALIDATION_2026-09-10.md`](docs/LIVE_SECURITY_VALIDATION_2026-09-10.md) — current
  ad-hoc-package evidence and explicit signed-package gaps.

## Release order

1. Finish `CI-03` repository/ruleset and production-environment enforcement.
2. Prove `REL-01` with controlled failing and clean release-path runs that publish nothing early.
3. Complete `REL-02` with real Apple credentials and a clean downloaded production candidate.
4. Use the verified candidate for the related `PKG-06` and `RELEASE-05` evidence still tracked by
   the remediation plan.

No source push, ordinary `master` update, or locally ad-hoc-signed build is a production release.

## Active gates

### [ ] REL-01 — Stop releases from bypassing verification — P0, S, [dev]

- First, disable automatic production publishing or reduce the workflow to a non-publishing debug
  build; this containment does not wait for the replacement CI graph.
- Change the publish workflow so a push to `master` cannot immediately publish artifacts.
- Use a version tag or manual approval as the release trigger.
- Make release jobs depend on the complete CI workflow introduced in CI-03.
- Add GitHub environment protection for production credentials and prevent parallel releases of the
  same version.
- Until REL-02 is complete, label artifacts as development-only and do not publish an unnotarized
  production build.

**Done when:** a deliberately failing CI check prevents publishing; an ordinary `master` push creates
no release; a protected tag/manual run is the only publishing path.

**Source reconciliation (updated 2026-08-31):** Production publication remains manual-only. The
workflow requires a protected stable tag already reachable from the default branch, evaluates the
complete reusable CI graph at that exact commit, serializes same-ref attempts without cancellation,
uses the `production` environment for temporary signing/notarization credentials, attests the fixed
candidate bytes, and creates an explicit-assets-only draft release last. Ordinary `master` pushes
cannot invoke it. REL-01 is repository-source complete and remains unchecked for enforced required
checks, protected-tag and environment settings, and controlled failing/clean hosted release-path
proof; trusted signing and attestation evidence remain REL-02/RELEASE-05.

**Hosted reconciliation (2026-08-31):** the manual-only trigger and aggregate CI are deployed on the
default branch. Draft PR `#1` proved a root-test failure propagates through the aggregate CI gate, but
it did not invoke the manual release workflow or its draft-publication terminal. REL-01 remains
unchecked for enforced required checks, protected-tag and production-environment settings, and a
controlled failing release-path proof that no draft or artifact publication occurs.

### [ ] CI-03 — Make CI and release one enforced graph — P1, M, [dev]

The required checks must include:

- bbd: typecheck, lint, test, build;
- protocol: typecheck and test;
- UI: typecheck, lint, unit test, coverage, and build;
- server: typecheck, lint, build, and packaging smoke test;
- RCS: format/vet where applicable, Go test, `govulncheck`, and the 9-test Python direct runner;
- root script tests, dependency integrity, and secret scanning; and
- Playwright admin smoke tests in a separate deterministic job.

Update branch protection so these checks are required. Release must `need` the same verified commit,
not rerun an unrelated subset.

**Done when:** intentionally failing each workspace blocks merge and publish, then the complete clean
matrix passes on Node 24.

**Source reconciliation (2026-08-29):** The five substantive jobs already feed one fail-closed
`Required CI gate`. CI is now reusable by the manual release workflow at the exact selected ref, and
the nonpublishing package job rejects a non-ARM64 macOS host or Node runtime before installation or
build work. CI-03 is repository-source complete and remains unchecked for owner-side branch/ruleset
enforcement, protection of the referenced production environment, clean and intentionally failing
hosted runs, timing/runner evidence, and final Node 24 aggregate verification.

**Hosted reconciliation (2026-08-31):** clean default-branch runs now pass the complete Node 24 graph,
including the ARM64 package-equivalence and aggregate gates. Disposable draft PR `#1` proved that a
named root-test failure reaches the hosted Node job and makes `Required CI gate` fail while every
other substantive result is exact success. CI-03 remains unchecked for enforced branch/ruleset and
production-environment protection, plus the literal each-workspace merge-and-publish blocking proof.

### [ ] REL-02 — Add trusted production signing and contain local-development signing — P0, L, [network/owner/prod-mac]

- Keep `setup-signing.sh` only as an explicitly local-development helper for stable TCC/privacy
  grants; it is not a production signer and must never be used to publish artifacts.
- Remove/revoke the existing stable self-signed identity, unencrypted raw key, P12, and dedicated
  keychain after the trusted replacement and rollback artifact are verified.
- If a development helper remains, use a protected ephemeral auto-locking keychain, random secrets,
  no exported plaintext private key, no broad codesign ACL, and no promise that TCC grants persist
  across builds.
- Use a protected Apple Developer ID identity in CI, a temporary locking keychain, hardened runtime,
  timestamping, notarization, and stapling.
- Remove the ad-hoc production fallback, enable DMG signing, and stop clearing quarantine in the
  installer.
- Turn `asar` on for packaging hygiene, unpacking only native modules/resources that require it; do
  not treat ASAR itself as a security boundary.
- Audit and minimize entitlements, especially disabled library validation and automation/privacy
  grants.
- Install the production app as root-owned and non-writable by the service account.
- Document credential rotation and emergency certificate revocation.

**Done when:** `codesign --verify --deep --strict --verbose=2`, `spctl --assess --type execute`, and
`xcrun stapler validate` pass on a clean downloaded artifact; Gatekeeper accepts it without clearing
quarantine; changing a byte invalidates verification; the runtime account cannot modify the installed
bundle; the retired identity/key material is absent; the dev helper cannot produce a reusable
unencrypted identity with broad signing authority.

**Source reconciliation (2026-08-29):** All owner-independent production source, configuration, and
operator guidance above is complete. The old reusable development signer is retired from repository
source rather than retained; local builds are explicit ad-hoc/nonpublishing artifacts. The manual
protected-tag path has exact Developer ID signing, scoped entitlements, final app and DMG
notarization/stapling, bounded ASAR admission, and a root-owned/user-immutable reversible installer
that does not clear quarantine. The checkbox remains open for real protected-environment/Apple
credentials, a clean downloaded artifact and tamper/Gatekeeper run, the production-like install and
rollback drill, and delayed owner removal of old machine-local identity material after rollback
retention permits it.

## Current blockers

As last verified on 2026-09-10:

- The repository's hosting/plan configuration did not provide the enforced branch/ruleset and
  protected-environment proof required by `CI-03` and `REL-01`.
- `REL-02` requires the owner's Apple Developer ID credentials and a clean downloaded candidate;
  the current ad-hoc package cannot satisfy it.
- Machine-local legacy signing material must not be removed until the trusted replacement and its
  rollback artifact have been verified.

## Historical evidence

Detailed implementation batches and dated hosted checks remain in the remediation plan as historical
evidence. Counts in those dated sections describe the former 70-item combined ledger. This release
plan is the current authority for the three gate statuses from 2026-09-12 onward.
