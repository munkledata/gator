# Signature Verification

The BlueBubbles Private-API helpers ship here as `.dylib` files (per macOS version:
`macos10/BlueBubblesHelper.dylib`, `macos11/BlueBubblesHelper.dylib`,
`macos11/BlueBubblesFaceTimeHelper.dylib`). Each `.dylib` has a `<Name>Helper.dylib.md5` sidecar
containing a single string — the official MD5 hash of that dylib. Verify one by running the
following in your macOS terminal and comparing the output to the matching `.md5` file (replace
`/path/to/dylib` with the dylib's path):

`md5 /path/to/dylib`

**GitHub Release Reference**: https://github.com/BlueBubblesApp/BlueBubbles-Server-Helper/releases

You can also check the currently-bundled helper versions by opening the `version.txt` file.
