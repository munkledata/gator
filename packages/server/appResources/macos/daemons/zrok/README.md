# `zrok` v2 daemon

The ARM64 executable at the stable packaged path `arm64/zrok` is zrok v2.0.4. Upstream names the
archive member and standalone command `zrok2`; Gator retains the existing resource filename so the
shell-to-daemon path contract does not change during the major-version migration.

The official release archive is pinned to tag `v2.0.4`, source revision
`6ff920390e77bf04b8e64871a049400cc417d871`, and SHA-256
`ad90ee0730bdd066a0a95c1f57bb250bac1b2d5c474ba662043820ea0d2b7e86`. GitHub's SLSA provenance
attestation verifies that exact archive against the official `openziti/zrok` release workflow,
tag, and revision. The extracted upstream `zrok2` payload hashes to
`82fd31ae9f4c7e73dfd96f1206f4ec828a235c5ea1f9af3e9ed0131a11e1bb17` and embeds matching Go
module/version/revision metadata.

The upstream bytes report Developer ID team `MN5S649TXM`, but `codesign --verify --strict` rejects
their embedded signature. Signer metadata alone is therefore not treated as proof. After the
archive, attestation, architecture, module, and revision checks, the tracked copy receives a valid
no-timestamp ad-hoc hardened-runtime seal with no entitlements. Its resulting size and SHA-256 are
recorded in `native-binary-manifest.json`. Packaging must replace that admission seal with the
selected Gator package identity; package verification strictly checks every nested signature,
same-Team policy for Developer ID builds, and the no-entitlement assignment.

The v2 adapter deliberately runs `share public <target> --headless --open --force-local`. `--open`
preserves Gator's public-tunnel behavior because v2 defaults to closed access. `--force-local` keeps
the spawned child as the share owner even if a separately managed zrok agent is running. The
reviewed v2 source retains the exact readiness header consumed by Gator.

zrok v2 stores enrollment in `~/.zrok2` and never reuses a v1 `~/.zrok` profile. Gator does not run
`enable`: v2 still requires the secret as a positional `zrok2 enable <token>` argument, so automatic
enrollment would expose it in the process table. Enroll v2 separately on the Mac before selecting
Zrok in Gator. The operator procedure and exposure warning are in `docs/OPERATOR_RUNBOOK.md`.

Run the local integrity check with:

```sh
node --test scripts/native-binary-manifest.test.mjs
```
