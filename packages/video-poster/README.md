# gator-video-poster

A tiny macOS program that writes one JPEG still (a "poster frame") from a video. The app's Shared
Media grid shows that picture on a video's tile instead of a bare play mark, without downloading
the whole video first.

The server serves posters at `GET /api/v1/attachment/:guid/poster?width=N`, for iMessage video
attachments only, and says so with `supports_video_poster: true` in `/api/v1/server/info`.
- 200: a JPEG with Content-Length; the longest side is at most N, from 64 to 1024, default 512.
- 404: there is no poster (not found, not a video, previews off, or a video it can't read).
- 503: busy, so try again later.

The route never returns the video itself.

```
gator-video-poster <input video> <output .jpg> <longest side in pixels, 16-2048>
```

It takes the frame one second in, or the middle of a shorter clip, since a first frame is often
black. Any frame within half a second is accepted, so it can use a nearby key frame. It:

- turns the picture the way the video is meant to be watched, so portrait phone videos come out
  upright;
- shrinks the picture to fit the longest side without changing its shape, and never enlarges a
  small video;
- writes a JPEG at quality 0.7 and prints `ok <width>x<height>`.

It uses only Apple's own frameworks: AVFoundation's `AVAssetImageGenerator` and ImageIO. The same
video, size and macOS version always give the same bytes.

| Exit code | Meaning                                                              |
| --------- | -------------------------------------------------------------------- |
| 0         | Wrote the picture                                                    |
| 64        | Wrong arguments                                                      |
| 65        | Not a video this Mac can read: broken, not a video, or sound only    |
| 73        | The picture could not be written                                     |

Messages on stderr are fixed text plus Apple's error number. They never contain a path.

## Why it runs in a sandbox

Videos come from strangers, and Apple's decoders parse them inside this program. So Gator starts it
only inside the same deny-by-default macOS sandbox as `sips` and `afconvert`
(`packages/bbd/src/data/imessage/appleToolSandbox.ts`). Inside it, the program may read only the one
video and write only one output folder: no network, no other files, no other programs. The only
extra permission it needs is the IOSurface graphics-memory driver, which `sips` already uses for
HEIC photos. A bug in Apple's video parser therefore cannot reach chat.db, Gator's settings or the
RCS session, even though Gator itself has Full Disk Access.

QuickLook's `qlmanage` was tried first and cannot be used this way. It always sandboxes itself, and
macOS refuses a second sandbox inside ours (`forbidden-sandbox-reinit`).

## Building

```
bash packages/video-poster/build.sh <output folder>
```

This needs Xcode's Swift compiler. It builds for Apple Silicon, macOS 15 or newer, like Gator. The
same Xcode version always gives the same bytes in any folder, because:

- the source is compiled by its plain file name, so no folder path ends up in the program;
- the output is always named `gator-video-poster`, because the linker's built-in signature records
  the file name.

## The copy inside Gator.app

Gator ships a prebuilt copy at
`packages/server/appResources/macos/tools/gator-video-poster/arm64/gator-video-poster`, stored in
Git LFS like the other bundled programs. Its fingerprint is pinned in
`packages/server/appResources/native-binary-manifest.json`, and at startup Gator passes the program
to the server only if its size and SHA-256 match (`packages/server/src/main.ts`).

The manifest also pins the SHA-256 of `main.swift` and `build.sh`, so `npm run test:root` fails if
the source changes and the copy doesn't. To update the copy after changing the source:

1. Run `bash packages/video-poster/build.sh packages/server/appResources/macos/tools/gator-video-poster/arm64`.
2. In the manifest entry, update `size`, `sha256`, `provenance.sourceBinarySha256`,
   `provenance.sourceFiles` and, if Xcode changed, `provenance.buildEnvironment`.

With the Xcode recorded there, `scripts/native-binary-manifest.test.mjs` also rebuilds the program
and checks the result is byte-for-byte the bundled copy. With another Xcode version that check is
skipped, because a different compiler produces different bytes.

## Tests

`scripts/video-poster.test.mjs` builds the program and runs it on the videos in `test-fixtures/`.
It runs as part of `npm run test:root`, and is skipped where there is no macOS or no Swift compiler.

The test videos are synthetic test patterns, made with ffmpeg 9.0 on a laptop:

```
ffmpeg -f lavfi -i testsrc2=size=160x90:rate=15:duration=2 -c:v libx264 -preset veryslow -crf 32 \
  -pix_fmt yuv420p -movflags +faststart -map_metadata -1 landscape-h264.mp4
ffmpeg -f lavfi -i testsrc2=size=160x90:rate=15:duration=2 -c:v libx265 -crf 32 -pix_fmt yuv420p \
  -tag:v hvc1 -map_metadata -1 plain.mov
ffmpeg -display_rotation 90 -i plain.mov -c copy -map_metadata -1 portrait-rotated-hevc.mov
ffmpeg -f lavfi -i testsrc2=size=160x90:rate=15:duration=0.3 -c:v libx264 -crf 32 -pix_fmt yuv420p \
  -map_metadata -1 short-clip.mp4
ffmpeg -f lavfi -i sine=frequency=440:duration=0.5 -c:a aac -b:a 32k -map_metadata -1 sound-only.m4a
```

`portrait-rotated-hevc.mov` is stored as a 160x90 picture with a 90° rotation tag, the way phones
store portrait videos. Its poster must come out 90x160.

## License

Apache-2.0, like the rest of this repository.
