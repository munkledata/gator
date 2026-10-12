# Gator Production Security Report

> **Historical snapshot — superseded 2026-08-04.** This report preserves evidence verified on
> 2026-07-30. For current priorities and open/closed status, use
> [`REMEDIATION_PLAN_2026-08-03.md`](../../REMEDIATION_PLAN_2026-08-03.md) for current repository-wide status.

**Host:** bubbless-macbook-pro (`100.88.163.43` tailnet / `192.168.1.11` LAN) · **Repo:** `bluebubbles-server` @ master, v2.0.12 (deployed) · **Date:** 2026-07-30

Every finding below was verified against the running system or the actual source. Items that did not survive verification have been dropped or downgraded and the reasoning is stated inline. Findings that appeared in more than one review pass have been merged into a single entry.

---

## Summary

Every state in this table describes the 2026-07-30 audit checkpoint unless a later correction is
stated explicitly.

| # | Severity | Finding |
|---|----------|---------|
| 1 | **Critical** | Google account cookies were anonymously downloadable during the 2026-07-30 verification; current rotation/purge evidence is tracked by SEC-12 |
| 2 | **High** | Socket.IO bypassed Caddy's admin-endpoint block at the audit checkpoint; the isolation fix now has regression coverage |
| 3 | **High** | 100 MB request bodies are buffered and parsed *before* any authentication check |
| 4 | **Medium** | The live password sits in cleartext ~16,700 times in Caddy's logs, because the API accepts passwords in URLs |
| 5 | **Medium** | SSH accepts passwords from the whole LAN and tailnet, and every SSH session inherits Full Disk Access |
| 6 | **Medium** | Webhook registration is a password-only, persistent message-exfiltration backdoor |
| 7 | **Medium** | Attachments are served inline with a sender-chosen Content-Type, with no security headers anywhere |
| 8 | **Medium** | Chrome Remote Desktop is running (it bypasses your router entirely), and its credentials are readable by the Gator service account |
| 9 | **Medium** | The Gator.app bundle is writable by the same account it runs as, and the app holds Full Disk Access + Accessibility |
| 10 | **Medium** | The FCM private key never actually reaches the Keychain — it silently falls back to plaintext in `config.db` |
| 11 | **Medium** | System Integrity Protection (SIP) is disabled |
| 12 | **Medium** | Tailscale: inbound wide open (`ShieldsUp: false`), a device offline 21 days, exit node advertising `0.0.0.0/0` |
| 13–22 | Low | Ten hardening / cleanup items (listed compactly) |
| 23–29 | Info | Seven notes, corrections and non-issues |

---

## 1. 🔴 CRITICAL — Google account cookies were publicly downloadable at the audit checkpoint

**What was verified on 2026-07-30:** The "history purge" on 2026-07-18 rewrote your branch, but
GitHub kept the old commit objects. The leaked Google cookie jar was served without a GitHub account.
Current external rotation and object-purge status cannot be proven from this repository; see SEC-12.

**Where:**
- `github.com/munkledata/gator` @ commit `557039c4fdc79b4c5c372f14fcaa47b1f3867f08`
- → `packages/rcs-sidecar/spike/cookies.txt` (39,105 B) and `packages/rcs-sidecar/spike/session.json` (3,180 B)

**Why it matters (plain English):** When you force-push over a commit, git stops *pointing* at it, but GitHub does not delete it. Anyone who knows the old commit ID can still download every file from it — and the old commit ID is published in your repo's public Activity feed and Events API. The file contains the complete Google master session cookie set (`SID`, `HSID`, `SSID`, `APISID`, `SAPISID`, `__Secure-1PSID`/`3PSID`, `__Secure-1PSIDTS`/`3PSIDTS`, `OSID`, …) scoped to `messages.google.com`. Whoever replays those cookies is logged into the Google account that backs your entire RCS bridge — your Google Messages history, and a pivot point into the rest of that account. The same account also owns your Tailscale tailnet and your Chrome Remote Desktop host (findings 8 and 12), so one compromise cascades.

**Verified:** With `GITHUB_TOKEN`/`GH_TOKEN` unset, a plain `curl` to `raw.githubusercontent.com` returned HTTP 200 and the full 39,105-byte file. This is the only finding in the report that needs no credential, no network access to your Mac, and no GitHub login. Your commit message from 2026-07-18 says the cookies "must be rotated" — memory says that was never done.

**Fix — order matters, rotate first:**

```bash
# 1. ROTATE (do this first — the file is public right now).
#    Google Account -> Security -> Your devices -> "Sign out" of all sessions.
#    Change the account password. Then re-pair the RCS bridge from the Gator dashboard.

# 2. KILL THE PUBLIC ACCESS IMMEDIATELY (self-service, takes 10 seconds):
gh repo edit munkledata/gator --visibility private --accept-visibility-change-consequences
gh repo view munkledata/gator --json visibility   # confirm: PRIVATE

# 3. Verify the objects are gone (should now fail without auth):
GH_TOKEN= GITHUB_TOKEN= curl -sI \
  "https://raw.githubusercontent.com/munkledata/gator/557039c4fdc79b4c5c372f14fcaa47b1f3867f08/packages/rcs-sidecar/spike/cookies.txt"

# 4. To actually DELETE the objects (only supported route), file a GitHub Support request
#    naming the repo and SHA 557039c4fdc79b4c5c372f14fcaa47b1f3867f08 and ask them to GC
#    unreachable objects. Pushing more commits will NOT do it.

# 5. Prevent a repeat:
brew install gitleaks
cd /Users/munkle/github/BB/bluebubbles-server
gitleaks protect --staged   # wire this into a pre-commit hook
```

> Note: making the repo private is the *kill switch*; the Support ticket is the *cleanup*. Do the rotation regardless — assume anything that was public for 11 days has been scraped.

---

## 2. 🟠 HIGH — Socket.IO bypassed Caddy's admin block at the audit checkpoint

> **Resolved-status note (2026-08-04):** The admin-isolation flaw described below was fixed in code
> and covered by regression tests. The original live evidence remains here for the historical record.

**What:** Caddy blocks `POST /api/v1/admin/config` with a 404, but the daemon re-exposes the exact same operation as a Socket.IO event on `/socket.io/*`, which Caddy *does* proxy. A remote caller with only the shared password can rewrite your entire server config.

**Where:**
- `packages/bbd/src/api/socketAdapter.ts:88-90` — mounts **every** registry operation as a socket event, unfiltered
- `packages/bbd/src/api/operations/adminOperations.ts:26-41` — `admin-update-config` is `auth: true` with **no** `adminOnly`
- `packages/bbd/src/config/ConfigService.ts:46-56` — `update()` does a bare shallow merge, no key allowlist, no validation
- Caddy: the `/api/v1/admin/*` → `static_response 404` rule only matches paths, and `/socket.io/*` is a different path

**Why it matters (plain English):** Your edge defence is a *path* filter. But the daemon publishes every API operation twice — once as a URL, once as a socket event name — and the socket path isn't filtered at all. So the one thing you deliberately hid behind a 404 is wide open through the side door. And unlike the `set-config` admin-command channel (which is local-only *and* validates its input at `adminCommandOperations.ts:109,175-186`), this path has no validation whatsoever. An attacker with the password can:
- set `password` to something else and **lock you out of your own server**
- repoint `serverAddress`, flip `tlsEnabled`, change `socketPort`
- set `proxyService` to `lan-url`, which makes the daemon bind `0.0.0.0` on the next boot (`backend.ts:255-256`) — i.e. remove the loopback-only protection

**Verified live against prod:** `POST https://gator.munkledata.com/api/v1/admin/config` with a valid Bearer password → **404** (blocked). A Socket.IO client to `wss://gator.munkledata.com` authenticating with only `auth: { password }` **connected**, and `emit('admin-server-status')` returned `{status: 200, version: "2.0.12-bbd"}`. `emit('admin-update-config', <string>)` returned a **400 zod validation error** — meaning it passed the password gate *and* fell through the adminOnly gate, and only the schema check stopped it. A valid object payload would have written config. Control: `emit('rcs-status')` (which *is* `adminOnly`) on the same socket returned **403 `admin_only`** — proving the fix works.

**Fix:**

```diff
  // packages/bbd/src/api/operations/adminOperations.ts:26-41
  {
      name: "admin-update-config",
      method: "POST",
      path: "/api/v1/admin/config",
      auth: true,
+     adminOnly: true,
      handler: async (_ctx, input) => { ... }
  }
```

```diff
  // packages/bbd/src/api/socketAdapter.ts:88 — never let the socket surface exceed the REST surface
  for (const op of registry.all()) {
+     if (op.path?.startsWith("/api/v1/admin/")) continue;
      const event = op.socketEvent ?? op.name;
      socket.on(event, ...);
  }
```

The Electron dashboard already sends `x-bbd-local-auth` (`packages/ui/src/lib/apiClient.ts:87-88`), so nothing legitimate breaks. As a third layer, route `admin-update-config` through the same `setConfig()` validation the admin-command channel uses (min password length, `assertSecureServerAddress`).

---

## 3. 🟠 HIGH — 100 MB request bodies are parsed before any auth check

**What:** Fastify buffers and JSON-parses the entire request body *before* your route handler runs — and both authentication and the rate limiter live *inside* the handler. So an anonymous internet caller can make the daemon allocate ~100 MB per request, unlimited concurrency, no lockout.

**Where:**
- `packages/bbd/src/backend.ts:123` — `API_BODY_LIMIT = 100 * 1024 * 1024`
- `packages/bbd/src/backend.ts:1092`, `:1246`, `:1268` — `Fastify({ bodyLimit: API_BODY_LIMIT })`
- Auth is at `packages/bbd/src/api/execute.ts:104-113`, i.e. *after* parsing
- `grep -rn addHook packages/bbd/src` → **nothing**. There is no `onRequest`/`preParsing` gate.

**Why it matters (plain English):** The rate limiter you built and tested only counts *failed password attempts*. A malformed giant body never reaches the code that counts failures — it returns 400 straight out of the body parser. So the limiter provides zero protection here. A 100 MB array of small numbers expands to roughly 400 MB of JavaScript heap. A handful of concurrent requests OOMs the daemon, taking down iMessage/RCS send and receive, socket fanout, and push. Caddy imposes no body cap either.

**Verified live, unauthenticated:** an 8,388,621-byte body to `POST https://gator.munkledata.com/api/v1/admin/command` was fully accepted (`size_upload=8388621`) and returned **400 FST_ERR_CTP_INVALID_JSON_BODY** — a 400, not a 401, which proves the parser ran before auth.

**Mitigating:** the launchd watchdog (`~/Library/LaunchAgents/com.gator.watchdog.plist`, `StartInterval 30`) relaunches Gator, so this is a flapping outage while under attack rather than a permanent one.

**Fix — two cheap layers:**

```jsonc
// ~/caddy/caddyfile.json — inside the gator.munkledata.com subroute, before the proxy handlers
{ "handler": "request_body", "max_size": 2000000 }
// exempt only the multipart upload path if you need large attachment uploads
```

```diff
- // packages/bbd/src/backend.ts:123
- const API_BODY_LIMIT = 100 * 1024 * 1024;
+ const API_BODY_LIMIT = 2 * 1024 * 1024;
```

Then register a Fastify `onRequest` hook that runs the same `isTrustedLocal`/`checkPasswordAuth` decision and replies 401/403 *before* the body parser, for every route except `/api/v1/ping` and `/api/v1/health`.

Reload Caddy after the config edit:
```bash
ssh bubbles@100.88.163.43 'curl -s -X POST http://127.0.0.1:2019/load \
  -H "Content-Type: application/json" -d @/Users/bubbles/caddy/caddyfile.json'
```

---

## 4. 🟡 MEDIUM — The live password is in cleartext ~16,700 times in Caddy's logs

*(This merges three separately-reported findings: the log exposure, the REST query-string fallback, and the Socket.IO query-string fallback. They are one issue: the code accepts passwords in URLs, and URLs get logged.)*

**What:** Your production password is sitting in plaintext in two Caddy log files, one of which never rotates and never expires. The root cause is that both API adapters accept the credential from the URL query string.

**Where:**
- Root cause: `packages/bbd/src/api/fastifyAdapter.ts:26-29` and `packages/bbd/src/api/socketAdapter.ts:23-25` — both fall back to `q["password"] ?? q["guid"] ?? q["token"]`
- Exposure: `~/caddy/logs/caddy.err.log` (**8,457 copies**, 12 MB, **never rotated**), `~/caddy/logs/access-2026-07-12T04-53-54.102-size.log.gz` (3,949), `~/caddy/logs/access-2026-07-17T12-17-24.443-size.log.gz` (4,310)

**Why it matters (plain English):** Anything in a URL gets written down by every proxy it passes through. Your old Flutter app build was sending `?guid=<password>` on every reconnect to the retired `bubbles.munkledata.com` host, and that host has been 502-ing since it was retired — so every one of those requests also wrote an *error* line containing the URL. `logging.logs.default` in your caddyfile has no `writer` and no `roll_*` settings, so it falls through to stderr, which launchd appends to `caddy.err.log` **forever**. The access log expires after 90 days; the error log never does.

The password is also weak on its own: 16 characters of app-name + year + first-name + `!`. The code comment at `fastifyAdapter.ts:22-23` already acknowledges this risk ("query-string credentials leak via proxy/CDN access logs… (audit S13)") and keeps the fallback anyway.

**Honest scope:** I verified every file in `~/caddy/logs` is mode `0600` and the directory is `0700`, there is exactly one non-system account on the box (`bubbles`, uid 501), there is no log shipper, and Cloudflare is grey-clouded so no third party holds a copy. So this is a *credential compromised at rest* problem needing local read or a backup — not something reachable from the internet. It stays at medium because the compromise has **already happened** (rotation is mandatory, not optional), the error-log copy is permanent, and the port-80 → 308 redirect means any client that ever hits `http://` sends the credential in cleartext on the wire.

**Fix — four steps, in this order:**

```bash
# 1. ROTATE the password in the Gator dashboard first. Pick something long and random,
#    not a pattern. Re-pair your phone clients.

# 2. Only AFTER rotating, destroy the historical copies:
ssh bubbles@100.88.163.43 '
  rm -f ~/caddy/logs/access-2026-07-12*.gz ~/caddy/logs/access-2026-07-17*.gz
  : > ~/caddy/logs/caddy.err.log
'

# 3. Stop the error log from carrying URLs again — edit ~/caddy/caddyfile.json:
#    logging.logs.default.exclude:  ["http.log.access", "http.log.error"]
#    and give `default` its own rolling file writer so launchd's unbounded append is retired:
#      "writer": {"output":"file","filename":"…/caddy.err.log",
#                 "roll_size_mb":10,"roll_keep":5,"roll_keep_days":30}

# 4. Belt and braces — redact query params at the edge even if a client sends them.
#    In the access log config, add to "request>uri":
#      {"filter":"query","actions":[{"parameter":"password","type":"delete"},
#                                   {"parameter":"guid","type":"delete"},
#                                   {"parameter":"token","type":"delete"}]}
```

**Code fix (two-stage, so nothing breaks unannounced):**

*Stage 1 (ship now)* — log a WARN once per client IP when `extractCredential` falls through to the query branch, so you can see who is still using it.

*Stage 2* — gate the fallback behind a config flag defaulting to `false`:

```diff
  // packages/bbd/src/api/fastifyAdapter.ts:26  (and socketAdapter.ts:23, same shape)
+ if (!allowLegacyQueryAuth) return undefined;
  const q = (request.query ?? {}) as Record<string, unknown>;
  const fromQuery = q["password"] ?? q["guid"] ?? q["token"];
```

What would break: only the stock Flutter BlueBubbles app and any RN build in legacy mode. The RN client already defaults to header auth, the Electron dashboard uses `x-bbd-local-auth`, the Socket.IO handshake reads `handshake.auth` first (safe — that travels in the CONNECT frame body, not the URL), and all the attachment/avatar/background routes call the same `extractCredential` so they inherit header auth automatically.

---

## 5. 🟡 MEDIUM — SSH accepts passwords LAN-wide and tailnet-wide, and SSH sessions get Full Disk Access

**What:** Two facts that are individually unremarkable and together are serious.

**Where:** `/etc/ssh/sshd_config` (stock — every auth directive commented out) + `/etc/ssh/sshd_config.d/100-macos.conf` (only `UsePAM`/`AcceptEnv`/`Subsystem`); TCC grant for `/usr/libexec/sshd-keygen-wrapper`.

**Why it matters (plain English):**
1. The effective policy is the OpenSSH default: `PasswordAuthentication yes`, `KbdInteractiveAuthentication yes`, `MaxAuthTries 6`, no `AllowUsers`, no fail2ban, no lockout. Unlimited reconnects means unlimited guesses.
2. The system TCC database grants **Full Disk Access** to `sshd-keygen-wrapper`. So a successful SSH login is not an ordinary unprivileged shell — it can read every privacy-protected location with no prompt.

Port 22 is closed at the router, but it is open to **every device on 192.168.1.0/24** (guest Wi-Fi, IoT, a visitor's laptop) and **every tailnet node**. The username is guessable (`bubbles`), and that account is in the `admin` group so `sudo` is one password away from root.

**Verified:**
- `ssh -o PreferredAuthentications=none bubbles@100.88.163.43` → `Authentications that can continue: publickey,password,keyboard-interactive` — password auth is genuinely offered.
- From LAN host 192.168.1.205, `nc -z 192.168.1.11 22` succeeds — the macOS firewall does not block it.
- Over SSH I read `~/Library/Messages/chat.db` (105 MB) and listed `~/Library/Safari/` with no prompt. The FDA inheritance is real.

**Partial mitigation:** `bubbles` is in `com.apple.access_ssh`, so macOS restricts SSH to that group.

**Fix — read the warning before running this:**

```bash
# ⚠️ FIRST: open a SECOND terminal and confirm your key logs you in, so you cannot
#    lock yourself out of a headless box:
ssh -o PasswordAuthentication=no bubbles@100.88.163.43 'echo key-auth-works'
```

```bash
# Then, on prod:
sudo tee /etc/ssh/sshd_config.d/010-hardening.conf >/dev/null <<'EOF'
PasswordAuthentication no
KbdInteractiveAuthentication no
PermitRootLogin no
MaxAuthTries 3
AllowUsers bubbles
LoginGraceTime 20
ListenAddress 100.88.163.43
ListenAddress 127.0.0.1
EOF
sudo launchctl kickstart -k system/com.openssh.sshd
```

The two `ListenAddress` lines take sshd off the LAN entirely — it will only answer on the tailnet and loopback. Also consider revoking the `sshd-keygen-wrapper` Full Disk Access grant in System Settings → Privacy & Security → Full Disk Access (this breaks `scp` of protected paths, so test your deploy routine first).

---

## 6. 🟡 MEDIUM — Webhook registration is a password-only persistent exfiltration backdoor

**What:** Anyone with the shared password can register a webhook and receive a real-time copy of every message the server sees, forever — with no dashboard prompt, no local confirmation, and **surviving a password rotation**.

**Where:**
- `packages/bbd/src/api/operations/webhookOperations.ts:17-26` — `POST /api/v1/webhook`, `auth: true`, **no** `adminOnly`
- `packages/bbd/src/api/operations/adminCommandOperations.ts:244-266` — `create-webhook`/`update-webhook`/`delete-webhook` are **absent** from `ADMIN_ONLY_CHANNELS` (:107-137)
- `packages/bbd/src/webhooks/WebhookSubscriber.ts:33-35` and `backend.ts:1096` — fans the full hydrated message DTO out
- `packages/bbd/src/networking/webhook.ts:43` — `return true; // a DNS name`

**Why it matters (plain English):** Both entry points are reachable from the internet — `/api/v1/webhook` via Caddy's `/api/*` rule, and `create-webhook` via the `POST /api/v1/admin/command` rule Caddy explicitly allows. The dispatcher then pushes the complete content of every iMessage and RCS message to whatever URL was registered. The password alone already lets someone *read* your messages via `/api/v1/message/query`, so the exfiltration itself isn't new capability — **the real risk is persistence**. A webhook registered today keeps streaming after you rotate the password. It is a near-perfect backdoor for anyone who ever compromises the credential.

Separately, the SSRF guard (`isPublicHttpUrl`) only inspects IP *literals* — its last line returns `true` for every DNS hostname, and the dispatcher calls `fetch` with the default `redirect: "follow"`, so redirects are never re-validated either.

**Honest scope on the SSRF half:** I tested the headline target live. `curl -H 'Host: evil.example.com' http://127.0.0.1:2019/config/` → **403**. Caddy's admin API enforces its own Host/origin allowlist, and a DNS-rebinding webhook necessarily sends `Host: <attacker-hostname>`, so the "stop Caddy via `localtest.me:2019/stop`" path is blocked. The attacker also only controls the URL — the body is a server-generated message DTO — and the dispatcher returns nothing, so it is a blind primitive. The SSRF work is worth doing but is **lower priority** than the persistence fix.

**Currently latent:** `select id,url,events from webhooks` on prod returns **zero rows**. Nothing is registered today.

**Fix:**

```diff
  // packages/bbd/src/api/operations/webhookOperations.ts — all three ops (:21, :31, :40)
      auth: true,
+     adminOnly: true,
```

```diff
  // packages/bbd/src/api/operations/adminCommandOperations.ts — ADMIN_ONLY_CHANNELS (:107-137)
      "set-config",
      "purge-devices",
+     "create-webhook",
+     "update-webhook",
+     "delete-webhook",
```

Then, lower priority, close the SSRF hole: in `isPublicHttpUrl`, resolve the hostname with `dns.lookup(host, {all: true})` and run the existing private-range predicate against **every** resolved address; and pass `redirect: "manual"` to `fetch` in `WebhookDispatcher` (`webhook.ts:106`) and `WebPushSender`, re-validating any `Location`.

---

## 7. 🟡 MEDIUM — Attachments are served inline with a sender-chosen Content-Type, and there are no security headers anywhere

*(Merges the attachment-MIME finding with the missing-edge-headers finding — same fix surface.)*

**What:** Attachment downloads echo the MIME type straight out of `chat.db`, which is chosen by whoever *sent* you the message, served `inline` from the same origin as your web UI, with no `nosniff` and no CSP.

**Where:**
- `packages/bbd/src/api/attachmentRoutes.ts:135` — `if (location.mimeType) reply.type(location.mimeType);`
- `packages/bbd/src/api/attachmentRoutes.ts:99` — `Content-Disposition: inline`
- `packages/bbd/src/api/rcsAttachmentRoutes.ts:69,82` — same pattern
- `packages/bbd/src/api/securityHeaders.ts:25-30` — `setSecurityHeaders` is only ever called from `staticUi.ts:47` and `firebaseSetupRoutes.ts:30`, **never** from the attachment routes
- `~/caddy/caddyfile.json` — no `headers` handler on any route

**Why it matters (plain English):** If a stranger sends you an iMessage attachment whose MIME type is `text/html` (or an SVG containing script) and you open that attachment URL in a browser, the browser will *run* it as a web page on the `gator.munkledata.com` origin. That's the same origin as your dashboard. The script can then read the password out of `location.search` (attachment URLs are exactly the ones that carry `?guid=<password>` — see finding 4) and make same-origin authenticated calls to `/api/v1/admin/command`. There's no `X-Content-Type-Options: nosniff` and no CSP to stop it.

**Verified:** `curl -sI https://gator.munkledata.com/` returns exactly: `HTTP/2 200`, `accept-ranges`, `alt-svc`, `content-type`, `etag`, `last-modified`, `server: Caddy`, `vary`, `content-length`, `date`. No HSTS, no CSP, no nosniff, no frame-options, no referrer-policy. On prod, `select mime_type,count(*) from attachment group by 1` shows image/heic (1650), image/jpeg (1198), application/pdf (27) — no `text/html` today, but nothing in the code prevents it.

**Tempering:** exploitation needs you to open an attacker-sent HTML/SVG attachment *in a browser* — the native app doesn't render attachments as a web origin.

**Fix — code:**

```diff
  // attachmentRoutes.ts, rcsAttachmentRoutes.ts, chatBackgroundRoutes.ts, contactAvatarRoutes.ts
+ const RENDER_SAFE = /^(image\/(?!svg)|video\/|audio\/|application\/pdf$)/;
+ reply.header("X-Content-Type-Options", "nosniff");
+ reply.header("Content-Security-Policy", "default-src 'none'; sandbox");
+ const safe = location.mimeType && RENDER_SAFE.test(location.mimeType);
+ reply.header("Content-Disposition",
+     `${safe ? "inline" : "attachment"}; filename="${encodeURIComponent(location.transferName)}"`);
- if (location.mimeType) reply.type(location.mimeType);
+ reply.type(safe ? location.mimeType : "application/octet-stream");
```

**Fix — edge.** Add a `headers` handler to the gator route in `~/caddy/caddyfile.json`:

```jsonc
{ "handler": "headers", "response": { "set": {
    "Strict-Transport-Security": ["max-age=31536000; includeSubDomains"],
    "X-Content-Type-Options": ["nosniff"],
    "X-Frame-Options": ["DENY"],
    "Referrer-Policy": ["strict-origin-when-cross-origin"]
  }, "delete": ["Server"] } }
```

Add `preload` to HSTS only once you're confident. Note HSTS matters less here than it looks — your phone app is hardcoded to `https://gator.munkledata.com` and never makes the plaintext request HSTS exists to prevent — but it's free.

---

## 8. 🟡 MEDIUM — Chrome Remote Desktop is running, and its credentials are readable by the Gator service account

**What:** Two related facts. (a) CRD gives full interactive desktop access to this host and **completely bypasses your router** — so "only 80/443 are open" does not bound your exposure. (b) Its config file, containing a Google OAuth refresh token, the host RSA private key and the PIN hash, is readable by `bubbles` — the account the internet-facing Gator daemon runs as.

**Where:**
- `/Library/PrivilegedHelperTools/ChromeRemoteDesktopHost.app` (PID 1752 as `bubbles`; broker PID 1754 as **root**)
- `/Library/LaunchAgents/org.chromium.chromoting.plist` (`RunAtLoad`, also loads at the login window)
- `/Library/PrivilegedHelperTools/org.chromium.chromoting.json` — `-rw-------+ root:wheel` **with ACL `0: user:bubbles allow read`**

**Why it matters (plain English):** CRD makes *outbound* connections to Google's relay servers and accepts sessions through them, so it doesn't matter that your router forwards nothing. It's a fully internet-reachable graphical console into the production host, and it was missing from your service inventory. TCC grants it Accessibility, ScreenCapture and RemoteDesktop, so a session has complete control of the logged-in desktop. The only gate is the Google account `munkledata@gmail.com` plus a PIN — and that's the same account whose cookies are in finding 1 and which owns your tailnet.

The config file looks safe (`0600 root:wheel`) but an explicit ACL lets `bubbles` read it. I confirmed this by reading the file header as uid 501: it contains `host_id`, `host_name`, `host_owner`, `host_secret_hash` (an HMAC of the 6-digit PIN — offline-crackable in under a second), `oauth_refresh_token` and `private_key`. That ACL is Google's own installer design, not something you misconfigured — which is precisely the argument for not running CRD on the same account as an internet-facing service.

**Fix — decide whether you use it. You already have Tailscale, which is strictly better (device-keyed, no single Google-account point of failure).**

```bash
# If you don't need it — remove it:
sudo /Library/PrivilegedHelperTools/ChromeRemoteDesktopHost.app/Contents/MacOS/remoting_me2me_host --uninstall
sudo launchctl bootout system /Library/LaunchDaemons/org.chromium.chromoting.broker.plist
sudo rm -rf /Library/LaunchAgents/org.chromium.chromoting.plist \
            /Library/PrivilegedHelperTools/ChromeRemoteDesktopHost.app \
            /Library/PrivilegedHelperTools/org.chromium.chromoting.json
pgrep -lf remoting   # should return nothing
# Then revoke the three TCC grants in System Settings > Privacy & Security.

# If you keep it: treat the refresh token and RSA key as compromised (they've been readable
# by an internet-facing service account) — re-enroll the host from scratch, turn on 2-Step
# Verification with a hardware key on munkledata@gmail.com, and set a long PIN.
```

---

## 9. 🟡 MEDIUM — The Gator.app bundle is writable by the account it runs as

**What:** `/Applications/Gator.app` is owned by `bubbles:staff` and every part of it is writable by `bubbles`. The app holds Full Disk Access **and** Accessibility. So anything running as `bubbles` can rewrite the app's own code in place, and the rewritten code inherits all of Gator's privacy grants with no prompt.

**Where:** `/Applications/Gator.app` (`drwxr-xr-x bubbles:staff`); `/Applications` itself is `drwxrwxr-x root:admin` and `bubbles` is in `admin`.

**Why it matters (plain English):** macOS attaches privacy permissions to an app *bundle*. If an attacker can edit files inside that bundle, they can put their own code where the trusted app's code was, and macOS keeps honouring the permissions. There's no `app.asar` — the JavaScript sits unpacked in `Contents/Resources/app` and is loaded with no signature check. The bundle is signed with `com.apple.security.cs.disable-library-validation`, so an unsigned dylib dropped into `Contents/Frameworks` will load too. And the watchdog runs every 30 seconds, so an attacker just needs `pkill Gator` to force the relaunch.

**Verified:** the *running* app really is `/Applications/Gator.app` (PID 79144 plus helpers 79148–79171). `Contents/Resources`, `Contents/Resources/app`, `Contents/Frameworks` and `Contents/MacOS` are all writable by uid 501. TCC grants `com.gator.server` both `kTCCServiceSystemPolicyAllFiles` and `kTCCServiceAccessibility`. Signed with an Apple *Development* cert, not Developer ID.

**Honest scope:** this is a **persistence** mechanism, not an entry point. An attacker who can already write files as `bubbles` is already running in a context that holds Full Disk Access. What bundle-writability buys them is surviving restarts with a clean signature.

**Fix:**

```bash
sudo chown -R root:wheel /Applications/Gator.app
sudo chmod -R go-w /Applications/Gator.app
# Your deploy routine will now need sudo to replace the app. That is the point.
```

Also drop the **Accessibility** grant unless you can name the feature that needs it (System Settings → Privacy & Security → Accessibility). Full Disk Access alone covers `chat.db`; Accessibility is what lets a compromised daemon type into every app on your desktop. Longer term, ship packed into an `app.asar` with `asarIntegrity` enabled in electron-builder.

---

## 10. 🟡 MEDIUM — The FCM private key never reaches the Keychain (silent 128-byte truncation)

**What:** `security add-generic-password -w` reads the value from stdin through a buffer that caps at **128 characters** and still exits 0. Your code base64-encodes first, so the real ceiling is **96 bytes of plaintext**. The ~2.4 KB FCM service-account JSON blows straight through it, the readback check correctly fails, and the code falls back to writing the key as plaintext into `config.db`.

**Where:**
- `packages/bbd/src/data/config-db/SecretStore.ts:118-127` — feeds the value through the interactive `-w` prompt on stdin
- `packages/bbd/src/data/config-db/VaultedConfigStore.ts:203` and `:265` — `throw new Error("readback mismatch")`, caught and logged at `:207`/`:268`
- `packages/bbd/src/data/config-db/SecretStore.ts:88-103` — `available()` probes with the 2-byte sentinel `"ok"`, so the health check **can never detect this**

**Why it matters (plain English):** The whole "vault secrets in the Keychain" design is inert for the one secret that matters most. A Google Cloud service-account private key grants FCM Send for your project. It's currently a 1,704-character PEM sitting as plaintext JSON in `config.db`. Every *other* secret works, which is exactly why nobody noticed: the Cloudflare token is 53 chars, the VAPID key ~43, the SMB password short — all comfortably under 96 bytes.

**Verified on prod:** 16 occurrences of `could not vault` in `~/Library/Logs/Gator/bbd.log`, most recent `2026-07-29T05:25:05Z`, all naming `notifications.fcm.serviceAccount`. `strings config.db | grep -c 'BEGIN PRIVATE KEY'` = 1. I reproduced the root cause independently with a throwaway keychain item (created and deleted, nothing left behind): len 96 → MATCH, len 2400 → readback length **128**, MISMATCH, `setrc=0` in every case.

**Honest scope:** `config.db` is `0600` inside a `0700` directory inside a `0700` `~/Library`, and there's only one non-system account on the box. Reading the PEM requires code already running as uid 501 or root. It stays at medium because it silently defeats a control you explicitly built and believed was working, and because the plaintext lands in any manual copy of the app-support folder.

**Fix — envelope encryption. Do NOT switch to the argv form (`-w <value>`), which would put the PEM in the process table.**

1. In `MacKeychainSecretStore`, store one randomly generated 32-byte data key under account `bbd-data-key` (base64 = 44 chars, comfortably under the limit).
2. Add `encrypt`/`decrypt` helpers using `node:crypto` AES-256-GCM with that key.
3. In `VaultedConfigStore.#initSpec` (:199-205) and `#doSetConfig` (:261-266), for any secret whose base64 exceeds 128 chars, write the **ciphertext** into `config.db` and leave only the data key in the Keychain.

The existing verify-before-redact invariant stays unchanged — that's what saved you from data loss here. The design worked; only the transport was broken.

Also change `available()` (`SecretStore.ts:96`) to probe with a ~200-byte sentinel so this class of bug fails loudly at boot.

After fixing, **rotate the FCM service-account key** in Google Cloud, since it has been at rest in plaintext.

---

## 11. 🟡 MEDIUM — System Integrity Protection is disabled

**What:** `csrutil status` → **disabled**.

**Where:** prod host, kernel setting.

**Why it matters (plain English):** SIP is the macOS guardrail that stops even root from modifying system files, loading unsigned kernel code, or editing the TCC privacy database. With it off, a root-level foothold becomes permanent and invisible: root can write directly to `/Library/Application Support/com.apple.TCC/TCC.db` to self-grant Full Disk Access to any binary with no prompt, and install persistence SIP would normally protect. This host holds 8,381 plaintext RCS bodies, the full iMessage archive, an FCM private key and Google session cookies — it's the worst machine on your network to have SIP off.

**Verified:** `csrutil status` → disabled; `csrutil authenticated-root status` → **enabled** (so the sealed system volume is intact — this is SIP-only). FileVault is On; `spctl` assessments enabled.

**Important caveat before you change this:** SIP is not an attack path — it's a *post-root* guardrail. Nothing internet-facing becomes reachable because of it, and `bubbles` is already in the admin group with sudo, so root is reachable regardless. More to the point: `enablePrivateApi` is **True** in your prod config, and the private-API path injects a helper dylib into `imagent`/`Messages`, which genuinely requires SIP (AMFI) relaxation. This is very likely a **load-bearing functional dependency**, not a leftover from debugging.

**Fix — verify the dependency first:**

```bash
# 1. Turn off Private API in the Gator dashboard temporarily and confirm what breaks.
# 2. If nothing you need depends on it, re-enable SIP:
#    Shut down. Hold the power button until "Loading startup options".
#    Options -> Continue -> Utilities -> Terminal:
csrutil enable
#    Reboot, then verify:
csrutil status   # should read "enabled"
```

If injection genuinely requires it, the answer is *not* global SIP-off. Consider whether the Private API features are worth it, and until then treat this host as compromised-if-touched.

---

## 12. 🟡 MEDIUM — Tailscale: inbound wide open, a 21-day-stale device, exit node advertising everything

**What:** `ShieldsUp: false` means every tailnet peer can connect to every listening port on this host. `AdvertiseRoutes: ["0.0.0.0/0","::/0"]` makes it an exit node. `jeffs-s25-ultra` has been offline 21 days and still holds a valid node key.

**Where:** `tailscale debug prefs` on prod.

**Why it matters (plain English):** The tailnet is effectively a second LAN with no firewall between it and this host — including sshd on :22 with password auth (finding 5), AirPlay on :5000/:7000, and rapportd on :49568. A phone that was lost, sold, or wiped still has an enrolled node key. And an exit node routes peers' whole internet traffic through your Comcast line, egressing from 192.168.1.11, which also gives them reachability to the home LAN (Plex on .10, the router on .1, IoT devices) and attributes any abuse to your public IP.

**Verified from the client:** `ShieldsUp false`, `RouteAll true`, `RunSSH false` (good — the tailnet can't bypass sshd's own auth), `PostureChecking false`, 4 peers with `jeffs-s25-ultra` offline 21d. From my LAN host I confirmed 22, 5000, 7000, 49568, 80, 443 all accept connections.

**Two claims I could NOT verify, so don't act on them as fact:** the tailnet ACL is *inferred* to be default-allow (`src: ["*"], dst: ["*:*"]`) — the client can't dump it, and if you've tightened the policy file the whole inbound story collapses. And the "peers can pivot into 192.168.1.0/24 via the exit node" claim is plausible but I couldn't test it read-only.

**Fix, in order:**

```bash
# 1. Remove the stale device NOW — login.tailscale.com/admin/machines -> delete jeffs-s25-ultra.
#    While there, enable key expiry and device approval.

# 2. CHECK the actual ACL (don't assume). Admin console > Access Controls. If it still says
#    {"action":"accept","src":["*"],"dst":["*:*"]}, replace with tagged least-privilege rules.

# 3. If you only use Tailscale to REACH this host (not to exit through it):
sudo tailscale up --advertise-exit-node=false
#    and disable the exit-node route in the admin console.

# 4. Block peer-initiated connections to this host's listeners (confirm you have another way
#    in first — this blocks tailnet SSH-by-IP):
sudo tailscale up --shields-up
```

---

## 13–22. 🔵 LOW — hardening and cleanup

**13. Dead `bubbles.munkledata.com` → `localhost:1234` route is a latent full exposure.** `~/caddy/caddyfile.json` route 1 is a bare `reverse_proxy` with **zero** path filtering — no `/api/v1/admin/*` → 404 rule. It's dead today (nothing on 1234, verified 502), but the code-default `socketPort` **is** 1234 (`configSchema.ts:71`), so a config reset or fresh install would publish the entire backend unfiltered. There is no *remote* trigger — `POST /api/v1/admin/config` is 404'd at the edge and `set-config` is in `ADMIN_ONLY_CHANNELS` — so only local access or a manual reset flips it. **This route is also what generated 10,345 502s and burned your password into the error log 8,457 times.** *Fix:* delete route 1 from `caddyfile.json` entirely and park the `bubbles` DNS record.

**14. Rate-limit key collapses everyone behind one NAT, and credential-less requests count as failures.** `packages/bbd/src/api/auth.ts:190-203` keys on the right-most non-loopback XFF hop, so all your LAN devices share one 10-failures/60s bucket; `auth.ts:148-151` records a failure even when **no** credential was presented, so anonymous scanners burn your budget. *Fix:* (a) only `recordFailure` when `presented != null`; (b) key on `(clientIp, credentialPrefix)` or add a much higher secondary cap. **Note:** the companion claim that "the publicly-served dashboard auto-generates failures forever" is **false** — I listed the Caddy `file_server` root and `/Users/bubbles/gator-web` contains exactly one 9,426-byte static landing page with zero occurrences of `fetch(`/`io(`/`WebSocket`. The admin SPA is loopback-only. No action needed there.

**15. Restart channels are remote, password-only destructive levers.** `hard-restart` calls `process.exit(0)` (`adminCommandOperations.ts:337-346`) and is deliberately outside `ADMIN_ONLY_CHANNELS`, on the one admin path Caddy explicitly allows. The claimed "durable outage requiring physical access" is **false** — the launchd watchdog (`StartInterval 30`) relaunches within 30–120s. Worst case is flapping while under attack. *Fix:* move `hard-restart`/`soft-restart` into `ADMIN_ONLY_CHANNELS`, or add a one-per-5-minutes throttle.

**16. Unauthenticated `/api/v1/health` discloses uptime and Full-Disk-Access health.** `backend.ts:1182-1186` returns `{ok, degraded, uptimeMs}` with no credential and bypasses the rate limiter entirely. `uptimeMs` is a precise reboot fingerprint; `degraded` tells an anonymous caller whether your chat.db read path is broken. *Fix:* return only `{ok: true}` unless `isTrustedLocal(...)`.

**17. `rcs.db` and friends are world-readable (0644).** `rcs.db` (8,381 plaintext message bodies, 79 attachment rows with a `decryption_key` column), `rcs.db-wal`, `rcs.db-shm`, `cursor.json` are all `0644`, and `cache/rcs-media` (70 decrypted attachments) is `0755`. The `chmod 0600` loop at `DrizzleConfigStore.ts:43-49` was never copied to the RCS stores. **Today the parent chain protects them** (`~/Library` and `~/Library/Application Support` are both `0700`, and there's only one account), so the real delta is zero — the risk is copy-propagation: `cp -p`, `rsync -a` and `tar` preserve mode, and this server ships a folder/SMB backup feature. *Fix:* add the chmod loop to `RcsCacheStore.ts:49`, pass `{mode: 0o600}` in `FileCursorStore.ts:70` and `RcsMediaCache.ts:150` (plus a follow-up `chmodSync`, since `mode:` is masked by your umask 022), and repair on prod: `chmod 600 ~/Library/Application\ Support/gator-server/{rcs.db,rcs.db-wal,rcs.db-shm,cursor.json} && chmod -R go-rwx ~/Library/Application\ Support/gator-server/cache`.

**18. Caddy's admin API on 127.0.0.1:2019 has no authentication.** Returns 200 on `/config/`. Two of the three claimed attack legs are refuted: it enforces origin by default (Host-spoofed request → **403**, so SSRF/rebinding is blocked) and `GET /config/` returns the literal unexpanded `{env.CF_API_TOKEN}`, never the secret. So this only matters to an attacker with a local shell — and `caddyfile.json` is `0600 bubbles` and `run.sh` is `0700 bubbles`, so that principal can already rewrite the edge by hand. This is Caddy's stock default, not a misconfiguration. *Fix (hygiene):* set `admin.disabled = true` in `caddyfile.json` if you never use the API, or bind it to a unix socket.

**19. Every log line is broadcast live to every password-authed remote client.** `backend.ts:414-419` pushes `new-log` to `AUTHED_ROOM`, which is joined on password auth alone — no `adminOnly` step. The redactor at `logger.ts:80-107` documents its own gap: it only scrubs structured-argument leaves, not interpolated strings. The daemon log is clean today (verified: 0 hits for `private_key`, `Bearer`, `password`, `SAPISID`, `guid=`), so this is latent. *Fix:* emit `new-log` to a `local-admin` room joined only when `isTrustedLocal` succeeded — `socketAdapter.ts:59` already computes `trusted`, and the Server Logs screen runs in the Electron shell which always has the token.

**20. `?size=full` contact avatars load every contact's full-resolution photo per request.** `contactAvatarRoutes.ts:45-49` → `MacContactsSource.ts:51-63` calls `getAllContacts(["contactImage"])` and discards all but one, with no cache. Size is attacker-selectable and a valid-password caller is completely unthrottled (the limiter only counts *failures*). *Fix:* memoise the `getAllContacts` result for a few seconds, and add a per-IP request-rate cap to the binary media routes.

**21. Staged uploads (2 GiB each) sit on disk ≥15 minutes and are only swept on the next upload.** `backend.ts:127` sets a 2 GiB cap; `attachmentUploadRoutes.ts:264` defers cleanup (necessary — imagent uploads asynchronously); the sweep at `:142-144` runs only at the *start* of the next request, with no total-bytes quota. Filling the Messages container breaks Messages itself. *Fix:* run the sweep on an unref'd `setInterval`, cap total staged bytes (evict oldest past ~4 GiB), and lower the per-file cap — iMessage itself caps well below 2 GiB.

**22. Miscellaneous LAN/host surface.** All confirmed, all cheap:
- **AirPlay + Continuity on all interfaces.** ControlCenter on `*:5000`/`*:7000`, rapportd on `*:49568` + UDP 3722, on a headless server that will never mirror a screen. Confirmed live from the LAN (port 7000 answered HTTP 403). Host is fully patched so there's no live exploit — this is pure surface reduction. *Fix:* System Settings → General → AirDrop & Handoff → **AirPlay Receiver OFF**, Handoff off, AirDrop → No One. Verify: `netstat -anv -p tcp | grep -E '\.(5000|7000) '` returns nothing.
- **macOS firewall is close to a no-op.** Enabled, but stealth mode off (host answers pings — confirmed), block-all off, "automatically allow downloaded signed software" **on**, and 19 allow-incoming exceptions including `/usr/bin/python3`, `/usr/bin/ruby` and `/usr/sbin/smbd`. It also cannot filter by source address, so it can never express "22 only from the tailnet". *Fix:* `sudo /usr/libexec/ApplicationFirewall/socketfilterfw --setstealthmode on --setallowsigned off --setallowsignedapp off` and `--remove /usr/bin/python3 --remove /usr/bin/ruby --remove /usr/sbin/smbd`. For real source-based rules use the `ListenAddress` approach in finding 5.
- **Docker's root helper is installed but Docker isn't in use.** `com.docker.vmnetd` runs as root (PID 760) with a world-writable socket (`srw-rw-rw-`), no dockerd, no containers. The 0666 mode is vmnetd's documented design, and `bubbles` can already sudo, so this isn't an escalation you need — it's unused root-daemon surface. *Fix if unused:* `sudo launchctl bootout system /Library/LaunchDaemons/com.docker.vmnetd.plist` (same for `com.docker.socket.plist`), then remove the plists, the helpers in `/Library/PrivilegedHelperTools/`, and `/Applications/Docker.app`.
- **Plex and Immich are proxied to the internet with no auth layer.** `video.munkledata.com` → **192.168.1.10:32400** (a *different* LAN host, so this box is a documented ingress into the rest of your network) and `photos.munkledata.com` → localhost:2283 (502, Immich down). `/identity` returns machineIdentifier and version unauthenticated — but that's an intentionally-public Plex discovery endpoint, the server reports `claimed="1"`, the version (1.43.3.10828) is current, and `/` returns 401, so Plex's own auth is working. *Fix:* delete the dead `photos` route; move Plex to its own remote access or the tailnet rather than cross-proxying into a second LAN host.
- **Grey-cloud DNS publishes your residential IP; wildcard DDNS keeps it current.** `dig +short gator.munkledata.com` → 73.63.73.217 (an origin IP, not a Cloudflare anycast address), and `dig +short nonexistent-xyz123.munkledata.com` → the same. No WAF, no DDoS absorption, no origin hiding. This is an accepted trade-off of self-hosting from home — orange-clouding would break Plex and raw sockets — and it exposes no credential. *Fix (optional):* narrow the DDNS from `*` to the explicit names you actually serve.

---

## 23–29. ⚪ INFO — notes, corrections, and things that are fine

**23. Two corrections to the evidence bundle — update these so later work isn't built on them.**
- **The lockout threshold is 10 failures / 60s, not ~5.** `auth.ts:63` is `constructor(maxFailures = 10, lockoutMs = 60_000, …)` and `backend.ts:243` uses the defaults; confirmed in the *deployed* artifact: `grep -o "maxFailures = [0-9]*" /Applications/Gator.app/Contents/Resources/bbd/daemon-entry.cjs` → `maxFailures = 10`. The probe saw 403 at attempt 5 only because the shared hairpin-NAT bucket had already absorbed ~6 earlier failures, and the limiter only forgives a key after 60s with *no* further failures. Not a contradiction.
- **The 2,185 HTTP 403s are Plex, not your rate limiter.** Re-parsing every access-log rotation: `video.munkledata.com` **2,185** / `gator.munkledata.com` **13**, and those 13 are this audit's own probe URIs. **The backend rate limiter has never fired on real traffic.** EVIDENCE.md lines 98 and 116-119 should be updated.

**24. Route inventory (complete).** 68 registry operations. Exactly **one** declares `auth: false` — `GET /api/v1/ping` (`coreOperations.ts:55-63`). **Eight** declare `adminOnly: true` (3 in `messageBackupOperations.ts`, 5 in `rcsOperations.ts`). The other 59 are password-guarded. All 8 non-operation Fastify routes enforce the same `isTrustedLocal` + `checkPasswordAuth` gate, plus `/oauth/callback` (loopback-guarded, not proxied) and the static-UI wildcard (which correctly defers `/api/` and `/socket.io` to `callNotFound()`). `packages/bbd/src/api/openapi.ts` is **dead code** — `generateOpenApi` has no production caller, so no spec endpoint is exposed. The Socket.IO connect path handles **no** events before authentication: listeners are registered only after the handshake check returns, synchronously.

**25. The local-auth token is in the renderer's argv — but it buys an attacker nothing here.** `packages/server/src/main.ts:243` passes `--bbd-local-auth=<64 hex>` on the command line, and `fastifyAdapter.ts:33-36`/`:62` accept the header with no peer or XFF check, so a request that traversed the proxy is trusted if it carries the token. I found the live value in `ps -axww` on prod. **However:** macOS only shows full argv to the same uid or root, `bubbles` is the only human account, and anyone at that level can already read `config.db` (which holds the plaintext password *and* the plaintext FCM key), `rcs.db`, and `chat.db` via the app's Full Disk Access. The token grants nothing they don't already hold, and I found no leak path to a remote party (`RcsSidecarService.ts:281` strips `BBD_*` from the sidecar env; the token is never served over HTTP; the Caddy file_server root contains no JavaScript at all). *Good hygiene, not remediation:* have the preload fetch the token over Electron IPC instead of argv, and have `gator-rcs-refresh.py` read a 0600 file instead of scraping `ps`. Also make `extractLocalToken` return `undefined` when `x-forwarded-for` is present.

**26. `gator-rcs-refresh.py` handles cookies correctly; two nits.** The cookie handling is **clean** — cookies travel in the POST body not argv (lines 158-164), the Firefox `cookies.sqlite` copy goes into a `tempfile.mkdtemp()` (0700) with an `rmtree` in a `finally`, and no log statement formats a cookie value (verified: 2,125 log lines, 0 hits for cookie patterns or `bbd-local-auth`). Two nits: line 40 uses `/tmp/gator-rcs-firefox-nudge` opened with a bare `open(..., "w")` — no `O_NOFOLLOW`, the classic /tmp symlink pattern — and line 119-131 scrapes the token out of `ps`. Both are unexploitable here (no second local account exists to plant the symlink; the file isn't currently present). *One-line fix:* `NUDGE_STAMP = os.path.join(HOME, "Library/Caches/gator-rcs-firefox-nudge")`.

**27. `sanitizeConfig` covers every live secret — but it's safe by coincidence.** I compared the strip list against the actual key set in prod `config.db`: `password`, `cloudflareDdnsApiToken`, `messageBackupSmbPassword`, and the whole `notifications…serviceAccount` (including the 1704-char private key) are all stripped. `oauthClientId` is correctly *not* stripped (a client ID is a public identifier; the secret half is). All four read paths call `sanitizeConfig`. **But** the schema is `.passthrough()` (`configSchema.ts:162-165`) and secrets are removed by a hand-maintained deny-list duplicated in two places (`sanitize.ts:12-19` and `VaultedConfigStore.ts:28-79`) with **no test asserting they agree**. Add a secret to one and forget the other, and `GET /api/v1/config` publishes it to any password holder. *Fix:* derive `sanitize.ts`'s nested strips from `SECRET_SPECS` (one source of truth) and add a CI test that every `SECRET_SPECS` path is absent from `sanitizeConfig(fullyPopulatedConfig)`.

**28. Minor code-quality items, no live exposure.**
- `staticUi.ts:36,40-41` does a **lexical** containment check (`resolved.startsWith(root + sep)`) then `createReadStream`, which follows symlinks — whereas `AttachmentStreamer.ts:55-64` correctly `realpath`s first. Also `decodeURIComponent` can throw a `URIError` on `/%`, producing a 500 instead of a 404. Not reachable today (loopback-only mount; Caddy serves the SPA itself).
- Several child processes launch by bare binary name resolved through `PATH` (`openssl`, `mount`, `diskutil`, `killall`, `osascript`, `security`, `tmutil`) while others correctly use absolute paths (`/usr/bin/sips`, `/usr/bin/aa`). All use `execFile`/`spawn` with fixed argv, so there is **no command injection** — the only risk is PATH substitution by a local attacker. *Fix:* use absolute paths consistently.
- `ZrokTunnel.ts:74,108-110` puts config values into their own argv slots with no `--` separator, so a value starting with `-` would be read as a flag. Admin-only channel, and zrok is unused on prod (`tunnelProvider: "none"`).

**29. Four previously-unidentified listeners are now attributed, and there are no backups.**
- `*:33988` (v6) and `*:45168` (v4) are `io.tailscale.ipn` peerapi (Taildrop/metadata/DNS); `127.0.0.1:49160` is the same process's local control API; `127.0.0.1:58901` is a second listener inside Gator Helper (PID 79150) alongside `127.0.0.1:1235`. All loopback-bound ones are correct. None is rogue. (`lsof` missed them only because an unprivileged `lsof` can't see other users' processes.) The one rider: with `ShieldsUp` off, any tailnet peer can **Taildrop a file** onto this host — a staging primitive, already covered by finding 12.
- **No backups exist at all.** `tmutil destinationinfo` → "No destinations configured", and the `gator-server` directory is additionally marked `[Excluded]`. No Dropbox/Drive/OneDrive/Backblaze/Arq. iCloud Drive is active but `~/Library/Application Support` is not inside `~/Library/Mobile Documents`, so nothing sensitive leaves that way. Good for confidentiality; **bad for availability** — a disk failure or ransomware event means total unrecoverable loss of 8,381 RCS messages, the iMessage archive, and your Caddy config. *If you add a destination:* check "Encrypt Backups", then `sudo tmutil removeexclusion "/Users/bubbles/Library/Application Support/gator-server"`. Note `~/caddy` is currently `[Included]`, so the 0600 Cloudflare token in `~/caddy/.env` would start being copied — encrypt the destination first. And fix findings 10 and 17 before backing up, or you'll be backing up a plaintext private key and world-readable message databases.

---

## ✅ What is actually solid

These were specifically attacked during this audit and held. This list is short on purpose — everything in it was tested, not assumed.

1. **The `/api/v1/admin/*` → 404 rule is bypass-resistant.** 22 evasion techniques all returned 404 while the baseline `/api/v1/admin/status` returned 401 (proving requests do reach the backend): `%2f`-encoded slashes, dot-segment traversal, double slashes, trailing dot/space/`%2e`, case variation (Caddy path matching is case-insensitive, so `/API/V1/ADMIN` also hit the 404), semicolon params, unicode division-slash, overlong forms. The ordering is safe because the two allowed matchers are **exact-path and method-constrained** (`POST /api/v1/admin/command`, `GET /api/v1/admin/status`), not prefixes, so they cannot be widened into a bypass.

2. **X-Forwarded-For spoofing cannot evade or poison the rate limiter.** 15 bad-password requests each with a *unique* spoofed XFF: attempts 1–10 returned 401, 11–15 returned 403 — the lockout fired on schedule despite unique spoofs. The reason is structural: Caddy appends the true peer to the **right** of any client-supplied XFF, and `auth.ts:190-203` returns the peer immediately when it isn't loopback (line 193) and otherwise scans **right-to-left**. Client-supplied entries are unreachable. Do **not** switch to Fastify `trustProxy` — line 193's short-circuit is what makes the loopback-only OAuth guards meaningful.

3. **The audit-S1 loopback-trust bypass is genuinely closed.** Every protected endpoint returned 401 unauthenticated through the public edge, including `POST /api/v1/devices`, `GET /api/v1/admin/status` and `POST /api/v1/admin/command`. A proxied remote client is not auto-trusted; `isTrustedLocal` is holding.

4. **The Socket.IO `adminOnly` gate works.** On the same authenticated socket that reached `admin-update-config`, `emit('rcs-status')` returned **403 `admin_only`** — which is exactly why adding `adminOnly: true` in finding 2 is a complete fix.

5. **TLS is clean.** TLS 1.3 negotiated by default (`TLS_AES_128_GCM_SHA256`), 1.2 accepted, 1.0 and 1.1 rejected, AEAD cipher. Port 80 issues a 308 to HTTPS.

6. **The daemon does not log credentials.** Fastify is constructed with no logger (`backend.ts:1092`), so the daemon never request-logs URLs. `bbd.log` returned **0** hits for `private_key`, `BEGIN PRIVATE`, `bbd-local-auth`, `Bearer `, `password`, `SAPISID` and `guid=` — the entire credential leak is Caddy's, not the app's.

7. **`sanitizeConfig` currently strips every secret in the live config**, verified key-by-key against prod (see #27). No live secret escapes to a lower-trust caller today.

8. **Sensitive data is not leaving the machine.** No Time Machine destination, no cloud-sync agent, `~/Library/Application Support` is not inside iCloud Drive, and `rcs-session.json` (the Google RCS session) is correctly `0600` — the Go sidecar does `tmp.Chmod(0600)` at `bridge.go:328`. `config.db`, `config.db-wal` and `config.db-shm` are all `0600`.

9. **The RCS sidecar is loopback-bound and token-gated** (127.0.0.1:8099, 401 without a bearer token), and `RcsSidecarService.ts:281` strips all `BBD_*` variables from its environment so the admin token isn't inherited by children.

10. **Only ports 80 and 443 are reachable from the internet** — 22, 445, 1235, 2019, 5000/7000, 32400 and 2283 all confirmed closed externally. *(With the one important caveat that Chrome Remote Desktop reaches Google's relay outbound and is therefore not bounded by this — finding 8.)*

11. **The launchd watchdog works.** `~/Library/LaunchAgents/com.gator.watchdog.plist` (StartInterval 30) relaunches Gator when the process is gone and pkill-relaunches after 3 consecutive failed `/api/v1/ping` probes. This is what turns findings 3 and 15 from outages into flapping.

12. **FileVault is On**, Gatekeeper assessments are enabled, the host is fully patched (macOS 26.6 / 25G72, installed 2026-07-27), `csrutil authenticated-root` is enabled, `sudo` requires a password (no NOPASSWD), and `~/.ssh/authorized_keys` is `0600` with exactly one key.

---

## 🎯 Do this now — in this order

**1. Kill the public GitHub cookie leak, then rotate the Google account.** *(Finding 1 — minutes)*
This is the only thing in the report that a stranger can exploit right now with no credential, no network access to your Mac, and no GitHub login. Make `munkledata/gator` private first (that stops the download immediately), then sign out of all Google sessions and change that account's password, then re-pair the RCS bridge, then file the GitHub Support ticket to actually delete the objects.

**2. Rotate the server password.** *(Finding 4 — minutes)*
It is sitting in plaintext ~16,700 times in two Caddy log files, one of which never expires, and it's a guessable 16-character pattern. Rotate it in the dashboard, re-pair clients, *then* shred the two `.gz` archives and truncate `caddy.err.log`. Do not shred before rotating.

**3. Close the Socket.IO admin bypass.** *(Finding 2 — one line of code)*
Add `adminOnly: true` to `admin-update-config` in `adminOperations.ts:30`, then add the `/api/v1/admin/` skip to the socket mounting loop in `socketAdapter.ts:88`. Nothing legitimate breaks — the dashboard uses the local token. This defeats an attacker who holds the (until step 2, compromised) password and closes the one hole that renders your carefully-built edge 404 rule pointless.

**4. Cap request bodies at the edge.** *(Finding 3 — one Caddy directive)*
Add `{"handler": "request_body", "max_size": 2000000}` to the gator subroute and reload Caddy. This is a five-minute change that removes the only unauthenticated denial-of-service path into the daemon; the code-side `onRequest` auth hook can follow at your own pace.

**5. Turn off SSH password authentication and take sshd off the LAN.** *(Finding 5 — 10 minutes, with one safety step)*
Drop the `010-hardening.conf` from finding 5 in place and kickstart sshd. **Confirm your ed25519 key works in a second terminal before you do it** — this is a headless box and a mistake here means a trip to the closet. This removes an unlimited-guess password door into a shell that inherits Full Disk Access, reachable from every device on your LAN and every tailnet node.

---

*At the 2026-07-30 checkpoint, the remaining findings were considered schedulable; the items above
had the smallest gap between "someone could" and "someone can, right now."*
