# BlueBubbles helper source checkpoint

This directory preserves the complete Git history used to build the admitted Messages helper. The
checkpoint is stored here because revision `872669801fc4e4acf6b5ef4ffbd50f5c25164e68` is a reviewed
local continuation of the historical upstream repository and is not published on its remote.

The native binary manifest pins the bundle path and SHA-256. To inspect the exact source without
network access:

```sh
git clone --branch h1-transport-framing --single-branch \
  bluebubbles-helper-872669801fc4e4acf6b5ef4ffbd50f5c25164e68.bundle helper-source
git -C helper-source rev-parse HEAD
```

The final command must print `872669801fc4e4acf6b5ef4ffbd50f5c25164e68`. This source checkpoint
does not activate the helper; production injection and helper transport remain disabled.
