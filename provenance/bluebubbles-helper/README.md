# BlueBubbles helper source checkpoint

This directory preserves the complete Git history used to build each admitted Messages helper. The
current checkpoint is revision `46e4af0ee23b3cebc0ef6d9ce55df7f367a626a8`, with tree
`4dcdf2c676f5bf1e0ef0a98c974fd0bb2918cc81`, a reviewed local
continuation of the historical upstream repository that is not published on its remote. The earlier
`008ba90f154793a86a706ece536f8a1947bcb0f3`,
`beeb4ad26586a998ac510ee1bcb91693f1ed3ace`,
`7c48f212b46bc744844865902653bf8ba1e0d9f3`,
`7b5d0e16d784f88d3af0807e21fb5ef50234482f`,
`49514a1c4b4b1b273c0a3eab3bb329e8ed769465`,
`872669801fc4e4acf6b5ef4ffbd50f5c25164e68`, `a0b83cc051b91e2a9b5e749c564868f3ab2b4dd0`,
`7da713b76339577ffbdb1971fe288375a9cae5c8`,
`a88990a26402c87ff589705c720a9724ab3f5429`,
`53237ca9a1e2a00877dbaaf392aea3911f81d2b7`,
`cf6c79d9c75c53f8592346a908e43653cf035fe3`,
`a434d268c5f8d77205c58bff3b9adb1975f90f5b`,
`47f8b2b99cb9c24d6520ba1979566e5a803865b8`,
`4a18c827e56027428ac5371c76369b6bbca3e939`,
`3faa6b0d935fabcea8fa4f86a394b011df68bb5a`,
`28a25aa2e470e56753f7a2935e2057f1255dc845`,
`51635f69e86d859ed144cc9bc91884b595336b50`,
`89786f33baa44fb0dd15e842da4e3744917b3943`,
`e170955671645837ea6da13ead3e41d7fa485845`,
`b34360eb625d6aa5aca67154e2e2bd21d85885e4`,
`6ac7253597044d556feed0872971e98ff000be43`,
`6476f6877f6be1af4e1c752ad9630a95f7fc56ea`,
`859636d6c9c6a1da42946e837705c5dbd2147f8d`, and
`c4741a5b84db6de8b67902b47d53fab72b7f9b26`
checkpoints remain here as recoverable history. Their revision-named bundles remain covered by the
repository's Git LFS policy.

## Current group formatting checkpoint — 2026-12-06

The new complete bundle is
`bluebubbles-helper-46e4af0ee23b3cebc0ef6d9ce55df7f367a626a8.bundle`, SHA-256
`96f71bd9a5df6c5aadfa11d82c0726a28078fd475f44649a31904bce80454bd2` (6945951 bytes).
`git bundle verify` confirms complete `master` history (328 commits). The bundle was made from a
fresh clone with `master` set to the checkpoint, so no working checkout was changed. The admitted
bytes were built from this tip itself. On top of the one-to-one lookup checkpoint it has three
commits:

- `5f8a8c9` adds `send-narrow-group-formatted-message`, which sends formatted text to an exact
  existing iMessage group. It reuses the existing exact-group proof and the one-to-one formatted
  message builder, and never creates a chat.
- `a4145f9` documents that command.
- `46e4af0` deletes the macOS 10 Messages helper and the FaceTime helper from the source tree.
  Neither was ever built into the admitted artifact; the macOS 11+ Messages helper source is
  untouched by that commit.

Every other command, argument and reply is unchanged. On macOS 27.2.1 the helper validator passed
348 checks with zero failures (8 new), and all 134 checked selectors resolved.

- **Unsigned build:** SHA-256 `a545b3ee75151fe3a3af720a56c666544774deaa847299c5dd14492331cc0f93`
  (661560 bytes, linker-signed), Mach-O UUID `9F27618F-985C-33E4-B27C-F1ABABC36A6B`, SDK 27.2.
- **Signed artifact:** SHA-256 `8bf5b306ff5e0f4b245713944c5d82c7de525c8202c8f0009ae5984eca908ef7`,
  676016 bytes, the same UUID, CDHash `568e1c7b7a513b6e26f649ce0500afaa2d367d78`. It was signed on
  the owner's development Mac with their Apple Development identity (certificate `250D123D…`, team
  `L7FS2LN3TW`): identifier `BlueBubblesHelper`, hardened runtime, no secure timestamp, no
  entitlements.
- **Packaged form** (`local-adhoc-resign-v1`): 657824 bytes, SHA-256
  `ee85cee05e8a9ae6fd2eb4c41e4a8b08ea72740a6a9e379807895339a0cda0db`, predicted by the same
  re-signing, which on this Mac reproduced the preceding packaged digest exactly.

How the bytes were tied to the source (2026-12-06):

1. The unsigned build was made by `tools/build-helpers.sh` with the recorded build command (Xcode
   27.2, CocoaPods 1.17.0) from the checkpoint's own checkout. The preceding checkpoint was rebuilt
   the same way with the same Xcode (unsigned SHA-256
   `4a7e7cc9a95908dce4f36cd50d6458ca8ada290138b080d1733b8371611d091f`; it differs from the recorded
   Xcode 27.1 build). Both builds have 880 functions. A per-function comparison shows that only
   these changed: the `BBHActionSchemas` block (8000 to 8148 bytes),
   `BBHNarrowFormattedAttributedText` (740 to 776), `BBHNarrowFormattedAttributedTextMatches`
   (1252 to 1324), `BBHValidateNarrowFormattedData` (2036), now
   `BBHValidateNarrowFormattedDataForShape` (2092), and
   `-[BlueBubblesHelper handleServerEvent:data:transactionId:]` (35072 to 35156). The compiler
   renumbered 21 blocks (+3); each kept its size.
2. After an identical ad-hoc re-signing (no identity), the unsigned build and the signed artifact
   differ only in 6 bytes.

No live check has run against these bytes.

## Preceding one-to-one lookup checkpoint — 2026-11-08

The new complete bundle is
`bluebubbles-helper-008ba90f154793a86a706ece536f8a1947bcb0f3.bundle`, SHA-256
`2818acd0946a32ee2f87c988b4c59ea1b768e0880d39b06d0d184e5ec2d03b53` (6921664 bytes).
`git bundle verify` confirms complete `master` history (325 commits). The bundle was made from a
fresh clone with `master` set to the checkpoint, so no working checkout was changed. The admitted
bytes were built from this tip itself. On top of the 1000 MiB checkpoint it changes only the
one-to-one chat lookup (`getExistingIMessageChatFromGuid`), which serves `send-narrow-plain-message`,
typing and read-state. Sends to the owner's own address (a note-to-self chat) were refused there with
HTTP 409 on production. The lookup now also tries the other spelling of the chat (`any;-;X` or
`iMessage;-;X`) and last, read-only, asks the daemon to load the existing chat by its address.
Whatever it finds must still be this exact chat, not a group, on the iMessage account. It never
creates a chat, and it logs only which step found the chat or which check refused it. No command,
argument or reply changes. On macOS 27.2 the helper validator passed 340 checks with zero failures
(4 new), and all 134 checked selectors resolved (1 new: `IMChatRegistry
loadChatFromDaemonWithChatIdentifier:`).

- **Unsigned build:** SHA-256 `35eef3d2527e81af8db0e31671c58b63e37e9a6caeb6c8261db078e832cbb9fe`
  (662296 bytes, linker-signed), Mach-O UUID `37755A18-AF94-3692-9947-695CD72B824D`.
- **Signed artifact:** SHA-256 `1377ed65360b52fa2d7c026848a2f593f69c5a18e08da439181d7ec6edc0cf78`,
  676752 bytes, the same UUID, CDHash `c4de8daffc07c1f8dca886db72dca78e7b47d275`. The owner signed
  it with their Apple Development identity (certificate `250D123D…`, team `L7FS2LN3TW`): identifier
  `BlueBubblesHelper`, hardened runtime, no secure timestamp, no entitlements.
- **Packaged form** (`local-adhoc-resign-v1`): 658560 bytes, SHA-256
  `a9ce4567ed2031a824631879bc7c8a4eb582971ab5fc268684bb9663e92c6aaa`, predicted by the same
  re-signing that reproduced the three preceding packaged digests exactly.

How the bytes were tied to the source (2026-11-08):

1. The unsigned build was made with the recorded build command (Xcode 27.1, CocoaPods 1.17.0) from
   a `git archive` of a snapshot whose tree, `38885608b9dca84f3fa1d5cda32ab615a9190e01`, is this
   checkpoint's tree. Against the 1000 MiB checkpoint's unsigned build, a per-function comparison
   shows that only `-[BlueBubblesHelper getExistingIMessageChatFromGuid:transaction:]` changed (760
   to 1488 bytes) and one function was added (`BBHOneToOneGuidOtherSpelling`). The compiler
   renumbered 18 blocks (+10); each kept its size.
2. The unsigned build and the signed artifact are identical in every section, the symbol table and
   the string table; only the signature differs. After an identical ad-hoc re-signing (no
   identity), both give CDHash `e6e04e8248f25ea1e3b2677f2cf61f0399f3f789`; the files then differ
   only in 6 padding bytes after the signature blob.

## Earlier 1000 MiB attachment checkpoint — 2026-11-07

The new complete bundle is
`bluebubbles-helper-beeb4ad26586a998ac510ee1bcb91693f1ed3ace.bundle`, SHA-256
`afb2413cd1714780d13ed3ace34b2d1fb77765e27272daf948677c083f3037c5` (6918274 bytes).
`git bundle verify` confirms complete `master` history (324 commits). The bundle was made from a
fresh clone with `master` set to the checkpoint, so no working checkout was changed. The admitted
bytes were built from this tip itself. On top of the group create checkpoint it changes exactly two
constants in `BBHNarrowFP006Validation.h`: the FP-006 attachment caps become 1000 MiB per file and
1000 MiB per message (from 100 MiB and 200 MiB). Apple states no iMessage attachment limit; the
production Mac's Messages had already sent iMessage attachments of up to 969 MiB. Every command,
argument and reply is unchanged. On macOS 27.2 the helper validator passed 336 checks with zero
failures, and all 133 checked selectors resolved.

- **Unsigned build:** SHA-256 `c1d8fc43855ab8d6d69a6b184644c73206201e6463d07a3b02aff6dbea204b3b`
  (662152 bytes, linker-signed), Mach-O UUID `635982AB-88C1-30E6-8662-14A937F158A8`.
- **Signed artifact:** SHA-256 `0e1d86ee03d261dd76f325d6651833a3d468c4f1415a54d4ecabe65b84458518`,
  676608 bytes, the same UUID, CDHash `f8b9ad283875b92f8aba4230d2c5b1ada1930f67`. The owner signed
  it with their Apple Development identity (certificate `250D123D…`, team `L7FS2LN3TW`): identifier
  `BlueBubblesHelper`, hardened runtime, no secure timestamp, no entitlements.
- **Packaged form** (`local-adhoc-resign-v1`): 658416 bytes, SHA-256
  `e4c3a601e04bc043e8e2a334b3b7d7bb08f31e75313a9b3aa5bada699676da7a`, predicted by the same
  re-signing that reproduced the two preceding packaged digests exactly.

How the bytes were tied to the source (2026-11-07):

1. The unsigned build was made with the recorded build command (Xcode 27.1, CocoaPods 1.17.0) from
   a `git archive` of a snapshot whose tree, `c79f9182bb486d44986b189e946eb792bff7c911`, is this
   checkpoint's tree. Against the group create checkpoint's unsigned build, 32 of the 33 Mach-O
   sections are identical. `__TEXT,__text` keeps its 269420-byte size and differs in exactly 5 of
   68219 instructions, all of them the two cap constants. The string table (720 bytes longer) and
   the symbol entries that record the build folders also differ.
2. The unsigned build and the signed artifact are identical in every section, the symbol table and
   the string table; only the signature differs. After an identical ad-hoc re-signing (no
   identity), both give CDHash `9e1d4a1756ddb5239c16384a77f63c98dbd2a578`; the files then differ
   only in 6 padding bytes after the signature blob.

## Preceding group create checkpoint — 2026-11-07

The new complete bundle is
`bluebubbles-helper-7c48f212b46bc744844865902653bf8ba1e0d9f3.bundle`, SHA-256
`5676676ff1110bfde23b607410bdf040d8ed3a6aeb96786212a5962b8d08a50b`.
`git bundle verify` confirms complete `master` history (323 commits). The bundle was made from a
fresh clone with `master` set to the checkpoint, so no working checkout was changed. The admitted
bytes were built from this tip itself. On top of the preceding checkpoint it adds exactly two
commands, `create-narrow-imessage-group` and `clear-narrow-group-name` (see `FP006-CONTRACT.md`).
Every earlier command, argument and reply is unchanged. On macOS 27.2 the helper validator passed
336 checks with zero failures, and all 133 checked selectors resolved.

- **Unsigned build:** SHA-256 `8915be4535869ab7ade56fb8586ad858ec1e23ce590efddd6e95f9a8ff86a1ae`
  (661432 bytes, linker-signed), Mach-O UUID `885644D2-7047-3B51-B704-B6C773188681`.
- **Signed artifact:** SHA-256 `ed4117045188c819b4fcf207a1c9bc58f4aaa3552d8b4b0d3dac493b69a9c8ce`,
  675888 bytes, the same UUID. The owner signed it with their Apple Development identity
  (certificate `250D123D…`, team `L7FS2LN3TW`): identifier `BlueBubblesHelper`, hardened runtime,
  no secure timestamp, no entitlements.
- **Packaged form** (`local-adhoc-resign-v1`): 657696 bytes, SHA-256
  `7b3fc2cdc0556b98055be63aba07974a3f7de89b17fdf600c437541f06118f43`. The same re-signing of the
  preceding signed artifact reproduces its known packaged digest `f8eb892b…` exactly.

How the bytes were tied to the source (2026-11-07):

1. A rebuild from `git archive` of this checkpoint, with the recorded build command (Xcode 27.1,
   CocoaPods 1.17.0), matched the unsigned build in all 33 Mach-O sections, including the
   269420-byte `__TEXT,__text`. The only differences were 18 debug entries (9 `N_SO` and 9
   `N_OSO`) that record the build folders, and the string table that holds them.
2. The unsigned build and the signed artifact are identical in every section, the symbol table and
   the string table; only the signature differs. After an identical ad-hoc re-signing (no
   identity), both give CDHash `7afaf7bf4acb501420e23c64bb61b4f4054dbc50`.

No package, installation, or live check has run against these bytes yet.

### Review notes for this checkpoint

A source review of `7b5d0e1..7c48f21` found nothing blocking.

- **An empty group can remain.** If `chatForIMHandles:` makes a new group but the group proof or the
  roster check then fails, the empty group may stay in Messages. No message is sent, and the reply
  is `not_dispatched`. `FP006-CONTRACT.md` already says so.
- **An existing group is reused.** As Messages does, a group that already has exactly the requested
  people is reused, and the reply says so (`existing: true`).

## Preceding FP-006 checkpoint — 2026-10-29

The new complete bundle is
`bluebubbles-helper-7b5d0e16d784f88d3af0807e21fb5ef50234482f.bundle`, SHA-256
`6fff9ab6b0262e32ff91c67eebc20e7ee5700e9db4a1dfe2a93a1c032c6d6d04`.
`git bundle verify` confirms complete `master` history. The admitted bytes were built from
`1881a5650d091b3e1fadfb3b9bbd4f119a32b66b`; the bundled tip adds only `FP006-CONTRACT.md`, so the
build inputs are identical. The helper keeps every reviewed command, adds the FP-006 restore commands
listed in `FP006-CONTRACT.md`, and lets reviewed group commands accept `any;+;` addresses through an
exact-group proof (see the review notes below: it is not simply stricter). The helper validator passed 320 checks with zero failures, and all 129
checked selectors resolved on macOS 27.2 with Xcode 27.1. The unsigned build has SHA-256
`23ed169dbc4c708608889415756d03fcee67e2ce7d9f729ee6e424780a04f602` (643928 bytes); the signed
artifact has SHA-256 `7e098b21646bab9888bb0ee6264661e18cd1cd3785ab6ea7eb1c8c04ddd02938`, 658480
bytes, Mach-O UUID `E4C958F9-50E3-3DDC-BCE8-4D5268D14000`, signed exactly as the preceding
artifact. No package, installation, or live check has run against these bytes; every FP-006
capability stays off by default until its sender exists and one live check passes.

### Review notes for this checkpoint

A source review of `49514a1..1881a56` found nothing blocking. These notes correct or add to
`FP006-CONTRACT.md`, and the corrections go into that file in the next helper round. Changing it now
would move the bundled tip and break this pin.

- **Group lookup accepts the other alias.** The exact-group proof
  (`-fp006ExistingIMessageChatForGuid`) is not simply stricter than before. A request for
  `iMessage;+;X` can act on a chat stored as `any;+;X`, and the reverse, as long as the stored chat
  has a matching chat identifier, style 43, is a group chat, and has the `iMessage` account service.
  Ambiguous matches are refused. Because SMS and RCS groups can also be stored as `any;+;`, the
  helper relies on IMCore's service name to keep group commands off them; bbd adds its own chat.db
  check before dispatch.
- **A later file can fail after earlier transfers exist.** In `send-narrow-attachments`, if
  preparing a later file fails, transfers already created for earlier files are left orphaned. The
  helper replies `not_dispatched`, and nothing is sent.
- **Mark-unread can report success with no effect.** `mark-narrow-group-unread` can return success
  without changing anything when the chat was already unread. This is to be fixed in the next helper
  round.
- **The reply attachment is checked twice.** It is re-checked before the transfer is created, so
  there is a small gap between the check and the use. Both happen inside the same-user trust
  boundary.

## Preceding plain-text identity checkpoint — 2026-09-29

The preceding complete bundle is
`bluebubbles-helper-49514a1c4b4b1b273c0a3eab3bb329e8ed769465.bundle`, SHA-256
`170472340e6e59f77cba24c3e137f33da1f4e18d6ce2ada818f7b6dbe95e325c`.
`git bundle verify` confirms complete `master` history. The only new native action is
`send-narrow-plain-message`: exact `{chatGuid,message}`, bounded unstyled text, a proven existing
one-to-one iMessage chat, one dispatch, and the actual native object's canonical UUID acknowledgement.
Explicit not-dispatched and outcome-unknown responses prevent blind replay or fallback.
The existing validator passed 200 checks, with zero failures; 23 relevant selectors resolved.
Independent review, the Messages-only Release build, Apple Development signature verification,
and 12 focused existing artifact admission checks passed. No FaceTime helper was built or admitted.
The local Mac package built at `2026-09-30T00:06:23Z` passed full package verification and strict
app-signature verification; its manifest SHA-256 is
`a445cc69e1f08b76e4e702aaec3eea1218063a10452563c2e6a04633907e0d3e`.
The package is installed in `/Applications/Gator.app`; strict app seal and 486-file/link copy
equivalence passed. The previous app and stopped state are preserved privately under
`plain-identity-20260929.SNAbYhzN`, as recorded in the operator runbook; all nine copied SQLite stores
passed immutable read-only `quick_check`. Fresh Messages authenticated this exact helper and both
refreshed helper/injector health reporters are HEALTHY. Matching Samsung acceptance remains open.

## Preceding Unsend checkpoint

The preceding Messages continuation is
`c4741a5b84db6de8b67902b47d53fab72b7f9b26` on helper `master`. Its complete bundle is
`bluebubbles-helper-c4741a5b84db6de8b67902b47d53fab72b7f9b26.bundle`, SHA-256
`d182fa0d53de19addad6f63ea0e3c23724c1eb7c56645a6c5b2cffefe48dde9a`. This replacement
repairs narrow Unsend's macOS 27 edit-history check: both supported getters must exist, the previous
edit count must be zero, and the part must not be edited. It preserves all other eligibility checks,
one-shot dispatch, and non-retryable post-dispatch uncertainty. Release diagnostics contain only
constant stage/outcome strings, never message data, identifiers, or exceptions. The existing
validation harness passed 186 checks with zero failures, and both new runtime selectors resolved.
Source review, the Messages-only build, Apple Development signature, admission review, and local
Gator package verification passed. At that checkpoint this exact helper was installed in
`/Applications/Gator.app` and authenticated with fresh Messages; both the injector and
availability-helper health reporters were healthy. Strict app-signature verification passed,
and the installed copy matched all 893 package
files with manifest SHA-256 `8e76138f86dfb9636f04054c9ae9110329de981a731c8fc7c13cbf9b9363c849`.
The local Gator 2.0.15 package was built at `2026-09-29T21:07:29Z` from server base
`75537204bfe72da8740ad09544d9dc156bc77017` with `sourceDirty: true`, Node 24.19.0,
npm 11.19.0, and Electron 42.10.1. These are local dirty-source checks, not clean-release evidence.
At this original checkpoint the fresh Mac/Samsung Unsend check had not run. The later server-only
correction and positive narrow Unsend/cold-reopen acceptance are recorded in the root post-remediation
plan; those later results do not claim live acceptance of the new `49514a1...` artifact. At the replacement
checkpoint, local/public ping returned HTTP 200, but overall readiness was NOT READY because of
unrelated degraded/unhealthy RCS readiness. No FaceTime artifact or broader mutation surface is
admitted.

The preceding Messages continuation is
`859636d6c9c6a1da42946e837705c5dbd2147f8d` on helper `master`. Its complete bundle is
`bluebubbles-helper-859636d6c9c6a1da42946e837705c5dbd2147f8d.bundle`, SHA-256
`bd715aa663982fe0692a0983103e2454a58f856f23d059734f641481de45dd1e`. `git bundle verify`
confirms that it contains the complete `master` history. In addition to the
allowlisted effect, exact group rename, and bounded mention commands preserved by the preceding
`cfbc986d40af8919f1743ab0e2a73a493343e01d` checkpoint, this tip adds separately gated exact-group
photo set/removal (`4dea94b393e3fb2454b1604aa34279a4f0552503`), participant addition
(`0611f06f1db1364667206c5cdd4ebd73a954c9c0`), participant removal
(`720fc849136b7b5c84d48ca5bcfaeec906002533`), and one-shot group leave at
`cc78dbf7d09ef2630659bee576a3ff57b4397b59`. The bundle tip also requires an exact one-field helper
handshake acknowledgement, bounds connection/authentication/write waits, and prevents rejected or
intentional socket closes from entering an uncontrolled reconnect loop. The leave
command intentionally reports every post-invocation result as outcome-unknown because Apple's void
private method provides no reliable immediate success proof. It also preserves the dedicated narrow
formatted-message and exact-chat whole-message deletion commands described below. These commands are
present in that built, Apple Development-signed, manifest-pinned, repository-admitted artifact.
Its signed SHA-256 is `0bc83bca0fc4e151d75ebe8e8f900762d013b7a5f4e45ea70232f7c252ad2c12`,
size 599808 bytes, and Mach-O UUID `C54106B6-11E2-30AC-9816-DC0FB009779E`; its unsigned SHA-256 is
`df29c44fa276c7802a06d9971d3ccb066fbd33b2b136fd7172e1dc6f102dafb9`. That artifact was
packaged, installed, and authenticated on the local Mac. Local Mac/Samsung Play v79 checks accepted
edit, effects, whole-message deletion, formatted server sync, and current-location delivery/rendering,
as recorded in the [dated device checkpoint](../../POST_REMEDIATION_PLAN_2026-09-18.md).
Unsend was rejected before dispatch and prompted the current repair. These historical passes do not
establish packaging, installation, or live Unsend behavior for the new artifact.

An earlier admitted Messages checkpoint was `6ac7253597044d556feed0872971e98ff000be43`.
Its complete bundle, `bluebubbles-helper-6ac7253597044d556feed0872971e98ff000be43.bundle`, has
SHA-256 `694c25944d930890083188d6fe7fc132d998f027cf178bdc1a8481cc707d1bab`. Its unsigned helper had
SHA-256 `198294c75a14457695e0c102b65ce472c317f50ef5f9c9dce0ee00fa73389343`; the 580064-byte signed
artifact had SHA-256 `a879c7eda40d28131f9b2d397fd8b4019a346f7772c741aa032d2bf83ed7492c` and Mach-O UUID
`1CD12AA7-8E69-334E-ACFC-55082A97BDA1`. Its local package verification and installation passed.
Those are historical facts about the earlier artifact, not packaging, installation, or live evidence
for the current replacement.

The separate FaceTime **link-only, source-only, unadmitted** checkpoint is
`edab5e84b99d7dbacbd5f9dad1672a04019263bb` on branch
`post01/facetime-link-hardening-20260928`. Its complete bundle is
`bluebubbles-helper-edab5e84b99d7dbacbd5f9dad1672a04019263bb.bundle`, SHA-256
`5c63ffaf708816399b3b3b1504aed6016a192dc913649c6d0ad8e8f63aff17ce`; `git bundle verify`
confirms complete history. This checkpoint hardens the inherited descriptor/socket transport and
reduces the FaceTime artifact to the exact empty-data `create-narrow-facetime-link` command. It
preflights the two retained TelephonyUtilities selectors, invokes link creation once, validates one
canonical Apple join URL, and never treats a timeout or malformed post-invocation callback as a
definite failure. Broad call controls, call events, old swizzles, and unrelated frameworks are not
reachable from this checkpoint. The retained selector headers are source evidence only: an exact
macOS runtime selector probe, build, signature/admission review, package verification, and one real
link check remain required before this helper or its capability can be enabled.

The next FaceTime **call-start, source-only, unadmitted** checkpoint is
`0d79b82b3cde93bebbe00d393b5ca18828329672` on branch
`post01/facetime-call-start-hardening-20260928`. Its complete bundle is
`bluebubbles-helper-0d79b82b3cde93bebbe00d393b5ca18828329672.bundle`, SHA-256
`b0bd61af8407f0a2976084b39ff713a5baa8ac4f5b8ee7a08b1c0a1f1a8b9942`; `git bundle verify`
confirms complete history. It preserves the link-only command and adds one separately gated,
one-to-one `start-narrow-facetime-call` command for a canonical E.164 phone number or lowercase
ASCII email plus an exact Boolean audio/video choice. It uses the FaceTime provider's default caller
identity, preflights the retained selector chain, invokes `dialWithRequest:` at most once, and always
reports outcome unknown after that boundary because the private API has no trustworthy immediate call
proof. It adds no answer, leave, group-call, alias, invite, or event surface. Runtime selector proof,
an exact build and artifact admission, package verification, and one real-call check remain required.

The following FaceTime **answer/leave, source-only, unadmitted** checkpoint is
`693647153e9f8c70d8d8ba105bc4ada3377ac789` on branch
`post01/facetime-call-control-hardening-20260928`. Its complete bundle is
`bluebubbles-helper-693647153e9f8c70d8d8ba105bc4ada3377ac789.bundle`, SHA-256
`c8787d474fdee1435402e6f7b6200806a44c91b49a29891d1ad908faf0668e9c`; `git bundle verify`
confirms complete history. It preserves link creation and one-to-one call start, then adds only exact
`answer-narrow-facetime-call` and `leave-narrow-facetime-call` commands for one canonical call UUID.
Both paths look up that exact call, require a FaceTime provider, and invoke at most one action;
answer also requires an incoming call. Neither path exposes answer-or-join, disconnect-all, call
enumeration, or event controls, and neither claims success after crossing the private mutation
boundary. Runtime selector proof, an exact build and artifact admission, server/client gates,
package verification, and real-call checks remain required.

The earlier merge checkpoint on helper `master` preserves both active source lines at
`a680aeb01155cc377d9ae505f7a23e8244f343ab`: Messages tip
`6ac7253597044d556feed0872971e98ff000be43` and FaceTime tip
`693647153e9f8c70d8d8ba105bc4ada3377ac789`. The branches changed separate Messages and FaceTime
trees after their shared base, and the post-merge focused harnesses passed 135/135 for Messages plus
all three FaceTime call, link, and transport checks. The complete merge bundle is
`bluebubbles-helper-a680aeb01155cc377d9ae505f7a23e8244f343ab.bundle`, SHA-256
`92ee41697f5707d8610d717597d20d48cd3902d78f563f674d7775c44de366c1`; `git bundle verify`
confirms complete history. This merge prevents either source line from being stranded on an
unmerged local branch. It does not admit, build, sign, package, or enable any additional helper.

The earlier **whole-message remote-delete, source-only and unadmitted at that checkpoint** revision is
`6476f6877f6be1af4e1c752ad9630a95f7fc56ea` on helper `master`. Its complete bundle is
`bluebubbles-helper-6476f6877f6be1af4e1c752ad9630a95f7fc56ea.bundle`, SHA-256
`3f46a9876d954f427e3e118a4431f036eed0f06c3245106d278d9efbb6fb9861`; `git bundle verify`
confirms complete history. The checkpoint preserves the intervening narrow formatted-message source
and adds only `delete-narrow-whole-message`: an exact `{chatGuid,messageGuid}` command for one stored
message in an existing style-45 one-to-one or style-43 group iMessage chat. It accepts no part index
and exposes no whole-chat deletion. The helper proves the complete bounded chat-item set belongs to
the exact target, invokes deletion once, and reports success only after the exact message GUID is no
longer stored; any unconfirmed post-invocation result is outcome-unknown and must not be replayed
automatically. The focused helper validation harness passed 182/182. At that checkpoint no binary had
been built, signed, pinned, packaged, installed, or live-tested, so its production capability remained
false. Its `859636d...` descendant subsequently passed local packaging, installation, and one
disposable-message deletion check. Those are historical checks, not acceptance of the current
replacement.

The native binary manifest pins the bundle path and signed binary SHA-256
`1377ed65360b52fa2d7c026848a2f593f69c5a18e08da439181d7ec6edc0cf78`. The complete
source bundle has SHA-256 `2818acd0946a32ee2f87c988b4c59ea1b768e0880d39b06d0d184e5ec2d03b53`.
To inspect the exact source without network access:

```sh
git clone --branch master --single-branch \
  bluebubbles-helper-008ba90f154793a86a706ece536f8a1947bcb0f3.bundle helper-source
git -C helper-source rev-parse HEAD
```

The final command must print `008ba90f154793a86a706ece536f8a1947bcb0f3`. The unsigned helper has
SHA-256 `35eef3d2527e81af8db0e31671c58b63e37e9a6caeb6c8261db078e832cbb9fe`; the signed
artifact is 676752 bytes with Mach-O UUID `37755A18-AF94-3692-9947-695CD72B824D`. The daemon supplies
file descriptor 4 as exact ASCII `48-lowercase-hex-secret:canonical-decimal-launcherPID`. The helper still
checks the Unix-socket peer PID and effective user ID, but compares that peer PID with the inherited
launcher PID rather than calling `getppid()`, which the Messages sandbox denies on macOS 27. The
preserved attachment command requires an existing one-to-one iMessage chat
and a private staged JPEG, PNG, or PDF no larger than 10 MiB. JPEG/PNG passed local Mac and Samsung
development-client acceptance with the previous helper. PDF passed its separate gate and one live
local Mac/Samsung development-client delivery check with the preceding helper on 2026-09-19. This
prior checkpoint added one bounded plain-text caption after the attachment in the same iMessage; it does not
alter attachment bytes or admit the generic multipart action. The separately gated caption path
passed one local Mac/Samsung development-client delivery check on 2026-09-20: one outgoing message
contained the caption and one linked PDF attachment. The previous checkpoint added a distinct
`send-narrow-reaction` command for the six classic tapbacks and their removals on an exact part-zero
target in an existing one-to-one iMessage chat. It verifies chat membership and a fresh reaction
acknowledgement; it does not activate the generic helper mutation transport, emoji reactions, or
multipart targets. The narrow reaction path and read-only account status have since passed their
separate local acceptance gates. This checkpoint includes vetted send-from-alias changes, bounded
typing start/stop and incoming typing events, narrow voice attachment upload, and fail-closed
read-state acknowledgement. It fixes the macOS 27 STOP readback race by waiting through IMCore's
bounded three-second cancel window before acknowledging. Alias change is enabled only through its
independent vetted-alias gate and passed one local packaged-Mac/Samsung switch, fresh readback,
restoration, and fresh readback on 2026-09-25. Read-state is enabled only behind its separate
exact-target live gate and has passed local packaged-Mac/Samsung state acceptance; typing still
requires separate peer-visible exchange acceptance. The source
checkpoint also adds one independent `send-narrow-contact` action. It accepts only a canonical,
server-generated vCard 3.0 up to 64 KiB for an existing one-to-one iMessage chat; it cannot add
captions, effects, replies, arbitrary fields, or widen the generic attachment command. One card
passed local packaged-Mac and physical-Samsung development-client delivery/render/open acceptance on
2026-09-25. The preceding checkpoint introduced only `send-narrow-reply`: nonblank plain text up to
64 KiB targeting exact part zero of a stored message in an existing one-to-one iMessage chat. The
current checkpoint preserves that command and independently rejects whitespace-only or
NUL-containing text and Boolean values masquerading as numeric part zero. It rechecks target
membership, sets both thread fields, sends once, and reports uncertainty instead of permitting a
blind retry when its fresh reply acknowledgement cannot be proved. On 2026-09-25, one live reply
passed local packaged-Mac and physical-Samsung development-client acceptance with one send and no
retry; the phone showed the quoted original and Delivered. The checkpoint alone does not activate a capability: exact binary
admission and a live helper connection must also pass. Developer-ID and Play-installed
release acceptance remain separate.

The preceding checkpoint added the independently gated `send-narrow-location` command. It accepts only one
canonical server-generated current-location vCard no larger than 1 KiB at the fixed
`Current-Location-CL.loc.vcf` name for an existing one-to-one iMessage chat. It rejects extra fields,
noncanonical coordinates, renamed or linked files, and generic attachment options. Failures before
the Messages send call are explicitly retryable; a missing acknowledgement after that boundary is
outcome-unknown and cannot be blindly replayed. The acknowledgement reads the exact submitted
message object rather than the chat-wide last message, avoiding a concurrent-send mix-up. Source,
validator, build, signature, and repository-admission checks passed for the preceding artifact, whose
local Mac/Samsung Play v79 delivery and live-card rendering checks subsequently passed. The new
replacement passed packaging, installation, and authenticated loading separately; no new phone check
has run against it.

Earlier checkpoints added the dedicated `edit-narrow-message` and
`unsend-narrow-message` commands. Both require exact part zero of an eligible, owner-sent,
non-retracted, ordinary plain-text message in an exact existing one-to-one iMessage chat. Edit text
and its compatibility text must be nonblank, NUL-free, and no larger than 64 KiB within a
conservative fifteen-minute window; unsend uses a conservative two-minute age limit. Both commands
require their selector before dispatch and return the exact target GUID only after the selector
returns. A failure after invocation is reported as a distinct non-retryable outcome-unknown result.
The legacy generic edit and unsend paths remain
unadmitted and disconnected from Gator. The preceding artifact passed live local Mac/Samsung Play v79
edit acceptance, but Unsend was rejected before dispatch. The later `c4741a5...` history repair and
server-only correction passed narrow Unsend and cold-reopen acceptance, as recorded in the root
post-remediation plan. The preceding `49514a1...` descendant and the current FP-006 checkpoint retain those guards; each needs its own
matching ordinary-send/reopen/Unsend check. It also carries the independently gated
`send-narrow-formatted-message` and `delete-narrow-whole-message` commands. They are on for the exact
admitted helper; the preceding artifact's formatted-sync and deletion checks passed, but those passes are not
new-artifact live evidence. Package verification alone cannot satisfy live gates.
Broad generic Messages mutations, general helper events, and FaceTime remain disabled.

The earlier source-only checkpoint, `e170955671645837ea6da13ead3e41d7fa485845`, hardened read/unread
acknowledgements and remains retained in the complete
`bluebubbles-helper-e170955671645837ea6da13ead3e41d7fa485845.bundle` (SHA-256
`778f4676b1fdf44afa221b6e3bc3d71cab074047b2831d3140dec8e257946cd2`). Its source is now included
in the current checkpoint; activation remains controlled by exact binary admission and the live helper
connection described above.
