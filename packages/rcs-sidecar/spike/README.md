# gator-rcs-spike — Phase-0 pairing/listen/send validation

A **throwaway** Go program (Prompt 1 of `docs/RCS_BRIDGE_PLAN.md` in the app repo) that
de-risks the Google Messages web-pairing flow before we build the real sidecar. It:

- pairs with Google Messages as a companion device using **Gaia cookie pairing** (QR pairing
  is dead as of ~May 2026);
- persists the libgm `AuthData` session to `session.json` (mode `0600`) and resumes from it
  without re-pairing;
- logs **every** event from the phone (messages, conversations, typing, alerts) via zerolog;
- lists your ~20 inbox conversations;
- can send a text with `send <conversationID> <text>`.

It embeds [`go.mau.fi/mautrix-gmessages`](https://github.com/mautrix/gmessages) **v0.2605.0**
(libgm). That library is AGPL-3.0 — this spike is for local validation only and is not
distributed.

## Prerequisites

- Go 1.26.10 or newer (`go.mod` pins the version).
- The **target Android phone** signed into the Google account you'll use, with Google Messages
  installed. If SMS/MMS should ride the bridge too, Google Messages must be the default SMS app.

## Step 1 — capture cookies

You need the Google Messages **web** session cookies from a browser. This is the fiddly part;
follow it exactly.

1. On the **phone**: open Google Messages → **Settings → Device pairing → Google Account
   pairing**. Leave that screen open (this is the "account pairing mode" the emoji handshake
   needs). If you don't enable this, pairing fails with `ErrNoDevicesFound`.

2. On your **computer**: open a **private / incognito** window. **Prefer Firefox.** Chrome's
   DBSC (device-bound session credentials) can bind the cookies to the browser and make the
   copied values unusable from this program.

3. Go to <https://messages.google.com/web> and sign in with the **same Google account** that is
   on the phone. Wait until the pairing/QR screen finishes loading.

4. Open **DevTools → Network**. Reload the page. Click any request to `messages.google.com`,
   then **right-click → Copy → Copy as cURL**.

5. Paste that into a file named **`cookies.txt`** in this directory. The program accepts either:
   - a full **"Copy as cURL"** paste (it extracts the `cookie:` / `-b` value automatically), or
   - a raw header line: `Cookie: SID=...; HSID=...; SSID=...; OSID=...; APISID=...; SAPISID=...`
   - or just the bare `name=value; name2=value2` cookie string.

   Required cookies: **SID, HSID, SSID, OSID, APISID, SAPISID**. Any `__Secure-*` cookies (e.g.
   `__Secure-1PSIDTS`) are passed through automatically — include them if present.

6. **Close the incognito window WITHOUT logging out.** Do **not** click sign-out; that
   invalidates the cookies you just captured.

## Step 2 — pair

```bash
cd packages/rcs-sidecar/spike
go build ./...            # or: go run .
go run .
```

With no `session.json` present, it reads `cookies.txt` and starts Gaia pairing. It prints a big
banner with **one emoji** — **tap the matching emoji on the phone** in the pairing dialog. On
success it writes `session.json` and connects.

The underlying call is `client.DoGaiaPairing(ctx, func(emoji string){ ... })` (from the pinned
libgm `pkg/libgm/pair_google.go`); the emoji callback is where the banner is printed.

## Step 3 — verify (the four plan checks)

1. **Pairing completes:** emoji tap succeeds and `session.json` appears in this directory.
2. **Resume without re-pair:** stop the program (`quit` or Ctrl-C) and run `go run .` again —
   it logs "Loaded session.json — connecting without re-pairing" and does **not** ask for
   cookies.
3. **Inbound events:** text the paired phone from another number — within seconds a
   `*libgm.WrappedMessage` "Message event" logs, showing `conversationID`, `sender`, `text`, and
   the SMS/MMS/RCS `type`.
4. **Outbound send:** run `convs` to list conversations, copy a `CONVERSATION ID`, then
   `send <conversationID> hello from the spike` — the text should appear in Google Messages on
   the phone, and the program logs the send `status`.

## Commands (while connected)

```
convs                          re-list inbox conversations
send <conversationID> <text>   send a text to that conversation
quit                           disconnect, flush session, exit
```

Ctrl-C also shuts down cleanly (disconnect + save session).

## Troubleshooting

- **`no paired-able device found` / `ErrNoDevicesFound`** — the phone is not in *Google Account
  pairing* mode, or a different Google account is signed in on the phone than in the browser.
  Re-open Settings → Device pairing → Google Account pairing on the phone and re-run.
- **`this Google account has multiple phones` / `ErrHadMultipleDevices`** — libgm picks the
  most-recently-active Messages device and it didn't answer the handshake. Make the target phone
  the most-recently-active device (open Messages on it), or unpair the others, then re-run.
- **`wrong emoji tapped` / `ErrIncorrectEmoji`** — you tapped the wrong emoji; re-run and tap
  the one in the banner.
- **`pairing timed out`** — tap the emoji promptly after it appears; re-run to retry.
- **`Gaia logged out` event, or auth failures right after resuming** — the cookies/session
  expired. Re-capture `cookies.txt` (delete `session.json` to force a fresh pair).
- **Cookies "don't work" from Chrome** — DBSC. Use Firefox incognito instead.

## Files

- `main.go` — session load/save, pairing, event handler, conversation list, send, REPL.
- `cookies.go` — cookie parsing (raw header line, bare string, or "Copy as cURL" paste).
- `session.json` — created on successful pair (gitignore-worthy; contains auth tokens).
- `cookies.txt` — you create this (secret; delete after pairing succeeds).
