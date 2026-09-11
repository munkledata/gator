# Unmerged Branch Audit — 2026-09-10

This report answers whether a branch that is not an ancestor of local `master` contains work that
must still be merged. It is a content audit, not an ancestry-only audit. No branch, tag, remote ref,
or user data was changed or deleted while collecting it; only this documentation was added or
updated.

## Result

At `master` commit `9befdb3f`, Git reported **58 non-symbolic unmerged refs**: 14 local and 44 remote.
Duplicate local, `origin`, and `gator` refs collapse to 26 logical development lines.

**Do not merge any of these branches wholesale.** Most are already represented in `master` through
rewritten or adapted commits, are obsolete dependency/build work, or are unfinished alternative
features. Merging their histories would reintroduce old architecture and, in several cases, reverse
intentional security or reliability decisions.

One apparently complete, potentially relevant historical behavior is genuinely absent: an old
voice-message conversion changed MP3-to-CAF audio from PCM to Opus. The other absent behaviors are
explicitly rejected, retired, or unfinished experiments. The voice conversion is preserved below as
a future compatibility decision, not silently discarded and not treated as remediation work tonight.

## Current and recent lines

| Ref group | Disposition | Content evidence |
|---|---|---|
| `gator/app-sync/additive-wire-fields` | Already integrated | Its tree matches the merged local `app-sync/additive-wire-fields` line; `git cherry` finds no missing patch. |
| `gator/security/audit-remediation` | Already integrated | Its tree matches the merged local `security/audit-remediation` line; no missing patch. |
| `fix/push-delivery-hardening` | Already adapted | The push patch has the same stable patch ID as master commit `e7c3ee11`; the iCloud operations are present through `10f1a449`; its version bump is obsolete. |
| local/remote `revert-802-fix/hide-dock-icon-setactivationpolicy`, `origin/master`, and symbolic `origin/HEAD` | Intentionally rejected as a merge | The upstream line adds and then reverts the Dock activation-policy change. Current master deliberately retains the safer adapted behavior in `c8c7eb21`. |
| local/remote `zach/findmy-key-extractor` | Superseded | Current typed Find My management, owner-only storage, atomic import, and decrypt readers replace the branch's single feature change. |
| local/remote `zach/oauth-improvements` | Safe portion adapted; remainder rejected | FCM API enablement was adapted in `0fc45860`. The Firestore billing flow, fixed sleeps, provider-English error matching, and old browser-window behavior were deliberately rejected. |
| local/`gator`/`origin` `development` | Mixed historical line; do not merge | Current BBD replaces its TypeORM/Koa runtime. Read-only database access, listener/cache recovery, transaction cleanup, complete frame decoding, log redaction, version display, Dock behavior, device removal, `Content-Length`, Auto Start, certificate parsing, stop-typing behavior, and tray appearance are present through newer implementations. |
| `origin/claude/swift-server-migration-plan-wmoxm6` | Separate future experiment | A roughly 305,000-line native Swift replacement server, not an incremental change to the current TypeScript product. |
| `origin/claude/tailscale-binary-management-ik56rv` | Separate future experiment | The Swift replacement plus managed-Tailscale work; it does not target the current Gator runtime. |

The development line also contains intentionally excluded or retired work: remote Zrok reservation
mutation, Google Contacts writes/VCF import, the legacy attachment-chunk endpoint, the old Daily
Messages card, and text formatting that the branch itself ultimately stopped forwarding to the
helper. Those are product decisions or obsolete client compatibility paths, not missing remediation
patches.

## Historical lines

### Already present through rewritten history

The remote tips below have a tree-identical local counterpart that is already an ancestor of
`master`. Different commit IDs reflect rewritten history, not different files:

- `zach/google-login`
- `zach/fcm-fix`
- `zach/private-api-refactor`
- `zach/fix/ngrok-config`
- `zach/fix/ngrok-v5`
- `v1.9.5/beta`
- `zach/feat/efficient-db-listener`
- `build-test`

Their later replacements are also materially stronger: current FCM provisioning is bounded and
typed, Private API helpers are retired by default, ngrok was replaced with reviewed Zrok support,
database watching was rebuilt, and ARM64 packaging now has architecture and provenance checks.

### Obsolete dependency and build work

- `dependabot/npm_and_yarn/socket.io-parser-4.0.5`: current lockfile uses 4.2.7.
- `dependabot/npm_and_yarn/http-cache-semantics-4.1.1`: current lockfile uses 4.2.0.
- `dependabot/npm_and_yarn/dns-packet-5.4.0`: the dependency is no longer installed.
- `dependabot/npm_and_yarn/electron-18.3.7`: current Electron is 42.10.1.
- `apple-silicon-build-compat`: its workaround downgraded Node/Electron, weakened types, and disabled
  browser-link handling. Current Node 24/Electron 42 ARM64 packaging and guarded URL policy supersede
  it.
- `zach/feat/fs-watch-debounce`: its incomplete delay experiment disabled real database processing.
  The current watcher has trailing debounce, a starvation ceiling, reconciliation, and lifecycle
  cleanup.

### Unfinished features retained only as references

- `zach/plugin-rewrite`: a 13-commit, 104-file pre-monorepo rewrite with incomplete services,
  debugging output, and no reviewed test boundary.
- `zach/plugin-rewrite-2`: a demonstration prototype with most plugin behavior commented out.
- `zach/call-history`: database entities without a complete API/UI; its service logs sensitive
  Keychain values and must not be merged.

These refs should be retained or archived until their future product value is decided. They should
not enter the remediation release candidate.

## Preserved voice-message compatibility decision

Commit `bdc1d32c` changed the retired server's `/usr/bin/afconvert` output from
`LEI16@44100` PCM-in-CAF to `opus@24000`, because Opus-in-CAF renders as an iMessage voice bubble.
Current master forwards a staged file and `isAudioMessage` to the optional Private API helper but has
no server-side `afconvert` step; its supported AppleScript fallback sends text only. Cherry-picking
the old one-line commit is impossible because that file and architecture no longer exist.

If server-side MP3 voice-message conversion is still a supported product requirement, implement it
as a small current-architecture feature and verify the resulting CAF plus a real phone send. Until
that decision, preserving this finding here prevents the behavior from being mistaken for merged
code. It is not one of the remediation plan's open security/release parents and is outside the
owner's explicitly deferred additional-feature work.

## Audited ref snapshot

These unique 12-character commit and tree abbreviations record the audited state while those objects
remain available in this repository. The refs were retained rather than deleted; create full archive
refs or a Git bundle before any future branch cleanup. The disposition names map directly to the
sections above.

| Ref | Audited tip | Tree | Disposition |
|---|---:|---:|---|
| `apple-silicon-build-compat` | `a53b852fb7d7` | `cb9dc6c85ae7` | superseded |
| `dependabot/npm_and_yarn/dns-packet-5.4.0` | `4c9a634769ff` | `45c744e33560` | obsolete dependency |
| `dependabot/npm_and_yarn/electron-18.3.7` | `fe0d99777004` | `c13f1712acf1` | obsolete dependency |
| `dependabot/npm_and_yarn/http-cache-semantics-4.1.1` | `96869e75d115` | `cb6a586aae3c` | obsolete dependency |
| `dependabot/npm_and_yarn/socket.io-parser-4.0.5` | `0fdadca2d1ba` | `02060b6ffd28` | obsolete dependency |
| `development` | `64fe4a84918e` | `526aa6e48868` | mixed line reviewed |
| `fix/push-delivery-hardening` | `ef363279f049` | `966b089311d6` | adapted/equivalent |
| `gator/app-sync/additive-wire-fields` | `1f86d59f290c` | `65a363915849` | tree-equivalent ancestor |
| `gator/apple-silicon-build-compat` | `9841c1b0d0cb` | `cb9dc6c85ae7` | superseded |
| `gator/build-test` | `64139b22ba2a` | `5ce84b01a219` | tree-equivalent ancestor |
| `gator/dependabot/npm_and_yarn/dns-packet-5.4.0` | `6863712111df` | `45c744e33560` | obsolete dependency |
| `gator/dependabot/npm_and_yarn/electron-18.3.7` | `4acf29e0a5e6` | `c13f1712acf1` | obsolete dependency |
| `gator/dependabot/npm_and_yarn/http-cache-semantics-4.1.1` | `28284ae5e729` | `cb6a586aae3c` | obsolete dependency |
| `gator/dependabot/npm_and_yarn/socket.io-parser-4.0.5` | `5eaa98ffff4c` | `02060b6ffd28` | obsolete dependency |
| `gator/development` | `88a4921bbd5a` | `6aaa345b826a` | mixed line reviewed |
| `gator/security/audit-remediation` | `587a6dfef6f6` | `62b4fa073e34` | tree-equivalent ancestor |
| `gator/v1.9.5/beta` | `8965230fe58f` | `4cf17a9b57b8` | tree-equivalent ancestor |
| `gator/zach/call-history` | `8ba9d1009ab6` | `6578164b9d55` | unfinished/separate experiment |
| `gator/zach/fcm-fix` | `d8365a82aa27` | `38107d7fcaf1` | tree-equivalent ancestor |
| `gator/zach/feat/efficient-db-listener` | `b267aec15a52` | `cfd8200e418a` | tree-equivalent ancestor |
| `gator/zach/feat/fs-watch-debounce` | `de73257840d3` | `c13d0195db2a` | superseded |
| `gator/zach/fix/ngrok-config` | `0e41eef8ec42` | `29e21d3fa3cd` | tree-equivalent ancestor |
| `gator/zach/fix/ngrok-v5` | `3daa18f759ac` | `e838f2951dc9` | tree-equivalent ancestor |
| `gator/zach/google-login` | `abb4f1646203` | `bc0ab0b02a7e` | tree-equivalent ancestor |
| `gator/zach/plugin-rewrite-2` | `d7b7129823a3` | `ea2b01168ef4` | unfinished/separate experiment |
| `gator/zach/plugin-rewrite` | `f80dd20cc6e4` | `a3c7fb0e4209` | unfinished/separate experiment |
| `gator/zach/private-api-refactor` | `cd71f361bfaf` | `433b0eb14760` | tree-equivalent ancestor |
| `origin/apple-silicon-build-compat` | `9841c1b0d0cb` | `cb9dc6c85ae7` | superseded |
| `origin/build-test` | `64139b22ba2a` | `5ce84b01a219` | tree-equivalent ancestor |
| `origin/claude/swift-server-migration-plan-wmoxm6` | `fd5204c066fd` | `5f45572821d5` | unfinished/separate experiment |
| `origin/claude/tailscale-binary-management-ik56rv` | `21cb038f4c81` | `5d0b7b0a94e9` | unfinished/separate experiment |
| `origin/dependabot/npm_and_yarn/dns-packet-5.4.0` | `6863712111df` | `45c744e33560` | obsolete dependency |
| `origin/dependabot/npm_and_yarn/electron-18.3.7` | `4acf29e0a5e6` | `c13f1712acf1` | obsolete dependency |
| `origin/dependabot/npm_and_yarn/http-cache-semantics-4.1.1` | `28284ae5e729` | `cb6a586aae3c` | obsolete dependency |
| `origin/dependabot/npm_and_yarn/socket.io-parser-4.0.5` | `5eaa98ffff4c` | `02060b6ffd28` | obsolete dependency |
| `origin/development` | `e2a5bf6e624d` | `91293b30f9ba` | mixed line reviewed |
| `origin/master` | `f2e2286241a7` | `9949969e98d0` | intentionally not merged |
| `origin/revert-802-fix/hide-dock-icon-setactivationpolicy` | `cce37d6d052a` | `9949969e98d0` | intentionally not merged |
| `origin/v1.9.5/beta` | `8965230fe58f` | `4cf17a9b57b8` | tree-equivalent ancestor |
| `origin/zach/call-history` | `8ba9d1009ab6` | `6578164b9d55` | unfinished/separate experiment |
| `origin/zach/fcm-fix` | `d8365a82aa27` | `38107d7fcaf1` | tree-equivalent ancestor |
| `origin/zach/feat/efficient-db-listener` | `b267aec15a52` | `cfd8200e418a` | tree-equivalent ancestor |
| `origin/zach/feat/fs-watch-debounce` | `de73257840d3` | `c13d0195db2a` | superseded |
| `origin/zach/findmy-key-extractor` | `ce9db48c0261` | `f043c0cc8266` | superseded |
| `origin/zach/fix/ngrok-config` | `0e41eef8ec42` | `29e21d3fa3cd` | tree-equivalent ancestor |
| `origin/zach/fix/ngrok-v5` | `3daa18f759ac` | `e838f2951dc9` | tree-equivalent ancestor |
| `origin/zach/google-login` | `abb4f1646203` | `bc0ab0b02a7e` | tree-equivalent ancestor |
| `origin/zach/oauth-improvements` | `3cb993091033` | `079ec66cae40` | part adapted; remainder rejected |
| `origin/zach/plugin-rewrite-2` | `d7b7129823a3` | `ea2b01168ef4` | unfinished/separate experiment |
| `origin/zach/plugin-rewrite` | `f80dd20cc6e4` | `a3c7fb0e4209` | unfinished/separate experiment |
| `origin/zach/private-api-refactor` | `cd71f361bfaf` | `433b0eb14760` | tree-equivalent ancestor |
| `revert-802-fix/hide-dock-icon-setactivationpolicy` | `488b4e62990a` | `9949969e98d0` | intentionally not merged |
| `zach/call-history` | `bfb88e9921cb` | `6578164b9d55` | unfinished/separate experiment |
| `zach/feat/fs-watch-debounce` | `f8d536c47fa3` | `c13d0195db2a` | superseded |
| `zach/findmy-key-extractor` | `b1a268cd51a2` | `f043c0cc8266` | superseded |
| `zach/oauth-improvements` | `ac08c120c45f` | `079ec66cae40` | part adapted; remainder rejected |
| `zach/plugin-rewrite-2` | `2404a46bf26c` | `ea2b01168ef4` | unfinished/separate experiment |
| `zach/plugin-rewrite` | `4d4852ea5cfd` | `a3c7fb0e4209` | unfinished/separate experiment |

## Verification method

The audit used these read-only Git comparisons, applied to every ref and grouped by identical tip or
tree:

```sh
git for-each-ref --no-merged=master refs/heads refs/remotes
git merge-base --is-ancestor <ref> master
git rev-parse '<ref>^{tree}'
git cherry master <ref>
git show --stat <candidate-commit>
git diff <candidate-parent>..<candidate-commit>
```

Tree hashes establish identical file content across rewritten commits. Stable patch comparison
establishes when the same change entered `master` under a different commit ID. Source review was used
for adapted changes and for branches whose old architecture has no direct file-to-file mapping.
