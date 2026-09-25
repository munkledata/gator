# BlueBubbles helper source checkpoint

This directory preserves the complete Git history used to build each admitted Messages helper. The
current checkpoint is revision `4a18c827e56027428ac5371c76369b6bbca3e939`, a reviewed local
continuation of the historical upstream repository that is not published on its remote. The earlier
`872669801fc4e4acf6b5ef4ffbd50f5c25164e68`, `a0b83cc051b91e2a9b5e749c564868f3ab2b4dd0`,
`7da713b76339577ffbdb1971fe288375a9cae5c8`,
`a88990a26402c87ff589705c720a9724ab3f5429`,
`53237ca9a1e2a00877dbaaf392aea3911f81d2b7`,
`cf6c79d9c75c53f8592346a908e43653cf035fe3`,
`a434d268c5f8d77205c58bff3b9adb1975f90f5b`,
`47f8b2b99cb9c24d6520ba1979566e5a803865b8`, and
`e170955671645837ea6da13ead3e41d7fa485845`
checkpoints remain here as recoverable history. Local master commit `a6b90e68` preserves the complete
chain through Git LFS.

The native binary manifest pins the bundle path and signed binary SHA-256
`75fee2fe775ca4966450e92d1a0fd54846d9bf360e4db7f2af2312a6e24e9521`.
To inspect the exact source without network access:

```sh
git clone --branch h1-transport-framing --single-branch \
  bluebubbles-helper-4a18c827e56027428ac5371c76369b6bbca3e939.bundle helper-source
git -C helper-source rev-parse HEAD
```

The final command must print `4a18c827e56027428ac5371c76369b6bbca3e939`. The daemon supplies file
descriptor 4 as exact ASCII `48-lowercase-hex-secret:canonical-decimal-launcherPID`. The helper still
checks the Unix-socket peer PID and effective user ID, but compares that peer PID with the inherited
launcher PID rather than calling `getppid()`, which the Messages sandbox denies on macOS 27. The
checkpoint hardens one attachment command: it requires an existing one-to-one iMessage chat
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
bounded three-second cancel window before acknowledging. Alias mutation remains off. Read-state is
enabled only behind its separate exact-target live gate and has passed local packaged-Mac/Samsung
state acceptance; typing still requires separate peer-visible exchange acceptance. The source
checkpoint alone does not activate a capability: the server gate, exact binary admission, and live
helper connection must also pass. Developer-ID and Play-installed release acceptance remain separate.
Broad Messages mutations, general helper events, and FaceTime remain disabled.

The earlier source-only checkpoint, `e170955671645837ea6da13ead3e41d7fa485845`, hardened read/unread
acknowledgements and remains retained in the complete
`bluebubbles-helper-e170955671645837ea6da13ead3e41d7fa485845.bundle` (SHA-256
`778f4676b1fdf44afa221b6e3bc3d71cab074047b2831d3140dec8e257946cd2`). Its source is now included
in the current checkpoint; activation remains controlled by the separate server gate and live helper
connection described above.
