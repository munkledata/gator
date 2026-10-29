# RCS full-size pictures: design note

Status: approved by the owner on 2026-10-23, with the decisions recorded at the end. The evidence
below is counts only.

## Problem

RCS pictures over about 21 KB reach `rcs.db` with no file. Smaller ones arrive with their file.

- Evidence (owner-run checks 6 to 9 plus access-log request body sizes, 2026-10-21 to 2026-10-23):
    - Every own picture that was stored was small: request bodies of at most about 21 KB, including test
      pictures of 18,529 and 18,867 to 19,125 bytes.
    - Every lost own picture was large, 224 KB to 5 MB: four at 01:13Z Oct 22, then 22:44Z, 00:01Z,
      04:04Z, 17:45Z (a 1 MB JPEG) and 17:50Z (a 1.8 MB PNG).
- The stored rows read `OUTGOING_DELIVERED`, `files=none`, `parts=0`.
- Neither the server version (2.0.29, 2.0.32, 2.0.33, 2.0.34), the file type nor the app's send path
  changes this.
- bbd.log shows no upsert, sweep or stream failure and `refused=0`. Sweeps that re-store older
  messages also bring no file for the lost pictures, so Google's own copy has no full media id either.

## Cause (inferred from upstream; this change's counter confirms it)

- Upstream mautrix-gmessages v0.2605.0 (`pkg/connector/handlegmessages.go`):
    - :1344-1356: a media part has a full `MediaID`, or only a preview (`ThumbnailMediaID` with
      `ThumbnailDecryptionKey`), or inline `MediaData`, or nothing yet (:1291, "Waiting for
      attachment").
    - For a preview-only part, upstream shows the preview and calls libgm
      `GetFullSizeImage(messageID, actionMessageID)` once per part (:1312-1313, :1408-1430,
      `pkg/libgm/methods.go:168`).
    - The full picture then arrives as a message update, under the same part id (`MessageWasEdited`,
      :909-935; CHANGELOG v0.4.3: "full-res media arriving later than the thumbnail").
- gator-rcs `attachmentsOf` (`packages/rcs-sidecar/normalize.go:271-290`) keeps only parts with a
  full `MediaID`. It never reads the preview or inline fields, and nothing calls `GetFullSizeImage`.
  So a large picture is dropped, and nothing ever asks for the full one.

## Change

1. **gator-rcs asks for the full picture.** When a message has a media part with no `MediaID` but a
   `ThumbnailMediaID`, gator-rcs calls `GetFullSizeImage(messageID, actionMessageID)` for that part.
   This applies to live frames (`handleEvent`) and to messages fetched by history sweeps and
   backfill (`FetchMessages`, behind `GET /conversations/{id}/messages`).
    - The request runs in the background, never under the bridge lock, and only for the pairing
      that saw the part.
    - It is one call with its own 5-second deadline. It holds no lifecycle lease and runs no
      auth-retry ladder, so it never delays shutdown (bbd gives the child 12 s after SIGTERM) or
      triggers a reconnect. A failed call, an auth error included, is retried once: the next time a frame, sweep or backfill shows the part at least an hour after the failure.
    - Limits, since each request makes the phone upload one full picture:
        - each (message, part) is asked for at most once per helper run, in a bounded in-memory set;
        - a request that failed or timed out is asked again once, the next time a frame, sweep or backfill shows the part at least an hour after the failure. There is no timer;
        - requests run one at a time, at least 30 seconds apart, so the phone is never asked for a
          burst of uploads while it also answers the long-poll's pings. A live request goes before
          history, even one that arrives while the worker waits out the gap;
        - at most 30 requests in any rolling hour, of which at most 20 for swept, backfilled or
          replayed messages, so a new picture is still asked for while history is re-read after a
          deploy;
        - sweeps and backfill ask only for messages from the last 30 days, while live frames always ask.
    - The in-memory set and the limits start afresh when the helper restarts, which happens on
      deploys and crashes, so a part can be asked about again in each run, within 30 an hour per run.
      The cookie refresh job (every 5 minutes, `StartInterval 300`) posts new cookies to the running
      helper and does not restart it.
    - A sweep's requests are a side effect of `GET /conversations/{id}/messages`, which serves the
      sweeps and backfill.
    - Previews are not stored or shown. gator-rcs still emits only parts that have a full `MediaID`,
      so bbd never lists a preview whose type or size differs from the original, and the app never
      caches a low-resolution copy. If the full picture never arrives, the picture stays missing, as
      it is today, and the counter shows that.
2. **gator-rcs counts.** One line per hour, only in an hour when something was counted, numbers
   only: "RCS picture parts in the last hour" with `parts_full`, `parts_preview`, `parts_inline`,
   `parts_not_ready`, `fullsize_requested`, `fullsize_failed`, `fullsize_timed_out`,
   `fullsize_deduped`, `fullsize_limited`, `fullsize_too_old`, `fullsize_arrived_own` and
   `fullsize_arrived_incoming`. The counts of the hour so far are also written when the helper stops.
   It is a warning, as bbd's own hourly summary is, because bbd.log keeps lines below warning level
   only when `persistLogs` is on. `docs/RCS_RUNBOOK.md` explains how to read
   it.
3. **bbd forwards the line and tells the app.**
    - The new sentence and its field names join the forwarded-sidecar allowlist
      (`RcsSidecarService.ts:415` and its field set), so the line reaches bbd.log.
    - A frame that brings a new media id for a stored message counts as a change in the
      `RcsCacheStore` upsert. The live path then sends its silent push (`RcsListener.ts:1173`), and a
      sweep calls `onRecovered` (`RcsReconciler.ts:1272`). Without this, a picture that arrives with
      unchanged status and text reaches only an app that is connected at that moment.
4. **The app needs no change.** `updated-message` goes through `upsertMessagesWithinTransaction`,
   which also writes the message's attachments (`src/db/repositories/messages.ts:821-830`).
5. **`rcs.db` needs no schema change.** The full picture arrives under the part's ActionMessageID, and
   the existing part logic lists it and downloads it (`#recordAttachmentParts`, `getAttachments`,
   `downloadMediaOfPart`). The no-part MIME fallback does not apply, because no preview is stored
   first.

## What it fixes, and what it doesn't

- New large pictures, sent and received, should get their file shortly after the phone answers the
  request.
- Upstream asks for full pictures only for incoming and phone-sent messages: `MessageWasEdited`
  returns early for outgoing ones (handlegmessages.go:913), and an echo of a bridge send converts no
  media. Whether the phone answers `GetFullSizeImage` for a picture sent from Gator is therefore
  unproven. The device check below is the go/no-go gate, and `fullsize_arrived_own` shows it in
  production.
- A full picture arrives under a new media id, so the app gets one silent push for it even when
  nothing new shows on screen yet.
- Pictures that are already lost come back only when something re-reads their message, the message is
  from the last 30 days, and the phone still has the full image. After a deploy these re-reads can
  queue up to 20 requests an hour, and most older lost pictures will not be re-read. The re-reads
  are:
    - both sweeps, the daily deep sweep (the newest 50 messages of every known conversation) and the
      sweep of a conversation with new activity, which run only with `rcsReconcileEnabled` on (off by
      default);
    - a backfill page;
    - Google's replay of older messages after a reconnect.
- **Pictures the owner sends no longer show twice, from the release after 2.0.37.** Until then sends
  did not link to the server's copy, so every picture sent from the app showed twice, and the owner
  accepted that: a stored picture was worth more than a single bubble. Google never returns our
  tmpID (Gator 2.0.36's diagnostic, 2026-10-28), so bbd now links each send to Google's copy by chat,
  words, file kind and time ("How a send links to its copy" in `docs/RCS_RUNBOOK.md`). A picture sent
  from the app then shows once. When its full picture arrives, the server stores it under the same
  message, and the app keeps showing its own copy of the picture. A picture whose type Google changes
  on the way (for example GIF to video), or whose copy arrives more than 30 minutes after the send,
  still shows twice, and so can a large picture sent with a separate text that has the same words as
  its caption ("A text and a picture with the same words" in `docs/RCS_RUNBOOK.md`). Pictures from
  other people never doubled.
- Inline `MediaData` parts stay unsupported. The counter shows whether they occur at all.
- The counter confirms the cause only for parts that carry a `ThumbnailMediaID`. If the lost pictures
  turn out to be "not ready" parts with neither id, nothing is requested. That needs a different fix,
  and the counter will show it.

## Tests (counts-only fixtures, no real ids)

- **gator-rcs (Go):**
    - the part classifier (full, preview only, inline, not ready);
    - the requester: once per part; one retry, when the part is seen again an hour after a
      failure; the rolling hour; room kept for live frames, and only history counted against its
      cap of 20; live requests served before history, including one that arrives during the gap;
      the 30-second gap; timeouts counted apart from errors; arrivals counted once, own apart from
      incoming; the counts reported when it closes; never called under the bridge lock;
    - the request: refused for a stale pairing or after shutdown; one call with its own 5-second
      deadline, no auth-retry ladder; Shutdown does not wait for one in flight;
    - `handleEvent` asks only for preview-only parts;
    - the `FetchMessages` 30-day window;
    - the exact format and the warning level of the hourly line.
- **bbd:**
    - the forwarded sentence and every field, at warning level;
    - a new media id counts as a change, for both the live push gate and the sweep's `onRecovered`;
    - a stored message that gains a full picture lists it once and fans it out once.
- **Planted breaks**, each of which must fail a test (40 in gator-rcs, 5 in bbd), including:
    - no request is made, or a request is repeated;
    - a part that already has a full id is asked for;
    - the hourly limit, the gap or the window is off;
    - a failure is never retried, retried within the hour, or retried more than once;
    - a timeout is counted as a plain error, or an arrival is miscounted;
    - the hour never rolls or rolls too soon; history has no cap, or live counts against it;
    - live requests are not served first, or one that arrives during the gap waits behind history;
    - the report is logged below warning level, or close skips the last report;
    - the request holds the lifecycle lease, runs the auth-retry ladder or uses the shared
      30-second deadline;
    - `changed` ignores new media, or counts a repeated frame.
- **Device**, after deploy and with the owner's go:
    - Wait 5 minutes after the helper starts, so that one cookie refresh has run. The first refresh
      after a start reconnects, and a request in flight then times out. The "Cookie reauth applied"
      line is info level, so bbd.log does not keep it by default.
    - Send one ~1 MB JPEG through + → Files to the self-chat.
    - It passes when the counts-only check8 on `rcs.db` confirms that the message has a stored part
      (`files=` with a size above 0 and `parts=1`) and the next counts line shows
      `fullsize_requested` ≥ 1 and `fullsize_arrived_own` ≥ 1. The size check8 prints is the one
      Google declares in the frame and may differ from the served size; the declared size is a
      label, not a measurement.
    - What the app shows depends on the release. Up to 2.0.37 the picture showed twice, and the
      server's copy had to show the picture, not a "not downloaded" placeholder, while the Caddy
      access log showed a GET of `/api/v1/rcs/attachment/<id>/download` answered 200 with a response
      size above 0 and at least about the size of the full picture, much larger than a preview of
      about 21 KB. Print sizes in kilobytes with a decimal point, such as `1083.0 kB`, because a
      phone-number mask hides any run of 7 or more digits, so byte counts of 1 MB and more do not
      show. From the release after 2.0.37 the picture links to its send and shows as one bubble that
      reaches Delivered; the app keeps showing its own copy and does not download it, so no such GET
      appears. To see the download then, send a picture from Google Messages on the paired phone
      instead, as the device check in `docs/RCS_RUNBOOK.md` describes.

## Release

- It ships as its own release.
- The tracked sidecar binary is rebuilt with the native-binary manifest's calibrated recipe:
  `GOTOOLCHAIN=go1.26.10` (go1.26.9 until the GO-2026-6809 update), `go mod vendor`, `CGO_ENABLED=0`, and
  `-mod=vendor -trimpath -buildvcs=false`. Run the recipe with the pinned Go itself first on `PATH`: its build step sets `GOSUMDB=off`, under which the go command refuses to switch to another toolchain.
- The manifest hash and the corresponding source are updated to match. The release job's offline
  rebuild must match the binary byte for byte.
- Rollback is the previous release. There is no `rcs.db` change, and full pictures stored meanwhile
  are ordinary parts that older code already reads.

## Owner decisions (2026-10-23)

1. Build it.
2. Limits: at most 30 requests an hour, and a 30-day window for sweeps and backfill.
3. Previews: not shown. The app waits for the full picture.
4. Doubled own pictures are accepted until linking is fixed.
5. Recovering pictures that are already lost may be hit or miss. There is no one-time recovery pass.
