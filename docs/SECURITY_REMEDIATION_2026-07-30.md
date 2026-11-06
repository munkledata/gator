# Security remediation — 2026-07-30

> **Historical snapshot — superseded 2026-08-04.** This document preserves the remediation evidence
> recorded on 2026-07-30. For current priorities and open/closed status, use
> [`REMEDIATION_PLAN_2026-08-03.md`](archive/REMEDIATION_PLAN_2026-08-03.md) for current repository-wide status.

Companion to the findings report at
[`SECURITY_AUDIT_2026-07-30.md`](archive/SECURITY_AUDIT_2026-07-30.md). This file covers the three
items acted on, and the two steps that only you can complete (they need a browser).

---

## Status

| #   | Item                               | State                                                                                                               |
| --- | ---------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| 1   | Google cookies public on GitHub    | At the 2026-07-30 checkpoint, rotation/purge proof remained required; current external status is tracked by SEC-12. |
| 2   | Socket.IO bypassed the admin block | Fixed in code + tests; deployment was still pending at the 2026-07-30 checkpoint.                                   |
| 3   | Live password in Caddy logs        | ✅ Password rotated and verified; logs scrubbed (0 occurrences remain).                                             |
| —   | Recurrence prevention              | ✅ Pre-commit secret guard installed (`scripts/check-secrets.mjs`).                                                 |

---

## 1. The GitHub cookie leak — status and remaining actions recorded on 2026-07-30

### Why making the repo private wasn't enough

`munkledata/gator` is a **fork** of `BlueBubblesApp/bluebubbles-server`. GitHub stores every repo in
a fork network as one shared object pool. A commit pushed to your fork is therefore reachable
through **any** repo in that network, including the upstream one you don't control.

Verified during remediation:

```
# after making your fork private:
raw.githubusercontent.com/munkledata/gator/557039c4.../spike/cookies.txt          -> 404  ✅
raw.githubusercontent.com/BlueBubblesApp/bluebubbles-server/557039c4.../same-file -> 200  ❌
```

The upstream path still returns the full 39,105-byte cookie jar to anyone, with no login.
**Only rotating the Google credentials actually revokes anything.**

### 1a. Rotate the Google account — do this first

The leaked file is a Netscape cookie jar for `messages.google.com` containing the full master
session cookie set (`SID`, `HSID`, `SSID`, `APISID`, `SAPISID`, `__Secure-1PSID`, `__Secure-3PSID`,
`__Secure-1PSIDTS`, `__Secure-3PSIDTS`, `OSID`). Anyone replaying those is signed into that Google
account. Cookies survive a password change unless you explicitly kill the sessions, so do both:

1. Go to **https://myaccount.google.com/device-activity** while signed in as the RCS bridge account.
2. **Sign out of every session** except the one you're using. This is the step that invalidates the
   leaked cookies — a password change alone does not.
3. Go to **https://myaccount.google.com/signinoptions/password** and change the password.
4. Turn on 2-step verification if it isn't already: **https://myaccount.google.com/signinoptions/two-step-verification**
5. Check **https://myaccount.google.com/permissions** for third-party apps you don't recognise.
6. Re-pair the RCS bridge: sign Firefox on the prod Mac back into `messages.google.com`, then confirm
   the refresh job recovers:
    ```bash
    ssh bubbles@100.88.163.43 'tail -5 ~/Library/Logs/gator-rcs-refresh.log'
    # upgraded helper: healthy line looks like: refresh result=applied stale=false
    ```

Assume anything that was public between 2026-07-17 and 2026-07-30 has been scraped. Treat the old
cookies as burned regardless of what the account activity page shows.

### 1b. GitHub Support request — paste this

Only GitHub staff can garbage-collect unreachable objects from a fork network. Open a ticket at
**https://support.github.com/contact** and paste:

> **Subject:** Request to purge unreachable commit objects containing leaked credentials from a fork network
>
> Hello,
>
> A commit containing live credentials was pushed to my fork and later removed from the branch by a
> history rewrite. The commit is no longer reachable from any ref, but the objects are still served
> by GitHub — including through the upstream repository in the fork network, which I do not control.
>
> - My repository: `munkledata/gator` (now set to private)
> - Upstream / network root: `BlueBubblesApp/bluebubbles-server`
> - Commit SHA: `557039c4fdc79b4c5c372f14fcaa47b1f3867f08`
> - Affected paths: `packages/rcs-sidecar/spike/cookies.txt`, `packages/rcs-sidecar/spike/session.json`
>
> Both files were downloadable without authentication when verified on 2026-07-30 at:
> `https://raw.githubusercontent.com/BlueBubblesApp/bluebubbles-server/557039c4fdc79b4c5c372f14fcaa47b1f3867f08/packages/rcs-sidecar/spike/cookies.txt`
>
> Please garbage-collect the unreachable objects for this network so these blobs are no longer
> retrievable. The credentials themselves have been rotated. Please confirm once the objects are
> purged.
>
> Thank you.

After they confirm, re-run the check — both should 404:

```bash
for repo in munkledata/gator BlueBubblesApp/bluebubbles-server; do
  GH_TOKEN= GITHUB_TOKEN= curl -s -o /dev/null -w "$repo -> %{http_code}\n" \
    "https://raw.githubusercontent.com/$repo/557039c4fdc79b4c5c372f14fcaa47b1f3867f08/packages/rcs-sidecar/spike/cookies.txt"
done
```

---

## 2. Socket.IO admin bypass — fixed; deployment pending at the 2026-07-30 checkpoint

Three code changes, each covered by a test that fails without it:

| Change                                              | File                                                 |
| --------------------------------------------------- | ---------------------------------------------------- |
| `adminOnly: true` on `admin-update-config`          | `packages/bbd/src/api/operations/adminOperations.ts` |
| Admin-path ops are never mounted as socket events   | `packages/bbd/src/api/socketAdapter.ts`              |
| Password read live from config, not a boot snapshot | `packages/bbd/src/backend.ts`                        |

**At that checkpoint, the running server still had the old code.** The deployment routine recorded
in the deploy notes was:

```bash
cd /Users/munkle/github/BB/bluebubbles-server
rm -rf dist packages/ui/build packages/server/releases packages/server/dist packages/bbd/dist
npm run release:version -- X.Y.Z   # run separately, then review/commit/tag the version diff
npm run build                       # packages the already-versioned commit; no source mutation
scp dist/Gator-*.dmg bubbles@100.88.163.43:/tmp/
# then the watchdog-safe install: bootout watchdog -> quit Gator -> ditto the new app -> reopen -> bootstrap watchdog
```

---

## 3. Password rotation — done and verified

The old password `[REDACTED — ROTATED]` appeared **16,690 times** in plaintext across
`~/caddy/logs/` (8,235 lines in two rotated `.gz` archives, 8,431 in `caddy.err.log`), because the
phone app sent it as a URL query parameter and Caddy logs full URIs.

**A finding worth remembering:** rotating the password in the dashboard _did not revoke it_. The
daemon captured `auth.password` once at boot, so the leaked password kept working. Confirmed live
on prod:

```
after set-config, before restart:   OLD password -> 200   NEW password -> 401
after restarting Gator:             OLD password -> 401   NEW password -> 200
```

That live result records the older build's behavior. Current dashboard-backed builds read the saved
password live for new HTTP checks and disconnect existing shared-password Socket.IO sessions when
the durable change commits. Restart remains a safe defense-in-depth response for this kind of
credential exposure, and is required if the installed build is old or has not been verified to have
the current revocation behavior.

Scrub result — only the matching lines were removed, archives remain valid gzip:

```
access-2026-07-12...gz: 11910 -> 7976 lines (removed 3934)
access-2026-07-17...gz: 13403 -> 9102 lines (removed 4301)
caddy.err.log:          18153 -> 9722 lines (removed 8431)
TOTAL REMAINING OCCURRENCES: 0
```

### Open at the 2026-07-30 checkpoint: stop sending credentials in URLs

The root cause is unfixed. `fastifyAdapter.ts` and `socketAdapter.ts` both accept the credential
from `?password=` / `?guid=` / `?token=`, so any client using that form re-poisons the logs.
Fixing it means requiring the `Authorization` header, which would break older app builds — so it
needs coordinating with the phone app rather than a unilateral server change.

Cheap interim mitigation — stop Caddy logging the query string at all, by adding to the
`gator.munkledata.com` server block in `~/caddy/caddyfile.json`:

```json
"logs": { "should_log_credentials": false }
```

---

## 4. Recurrence prevention — installed

`scripts/check-secrets.mjs` runs from `.husky/pre-commit` and blocks any commit whose staged diff
adds a cookie jar, PEM private key, cloud token, or a banned filename (`cookies.txt`,
`session.json`, `.env`, `*.pem`). Covered by `scripts/check-secrets.test.mjs` (7 tests, in the root
`npm test`). Verified end-to-end: a staged PEM key blocks the commit; `--no-verify` still lets a
human through deliberately.

Every rule requires an actual _value_, not just a well-known key name, so files that legitimately
discuss these keys (`config/sanitize.ts`, the audit reports, the tests) don't trip it.
