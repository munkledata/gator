# Production Gator handoff — 2026-10-04

This note records where the Mac production installation and readiness work stopped so another agent can continue without repeating completed deployment steps. **Production is publicly reachable, but not fully accepted.** Do not report it as production-ready yet.

## Current state at handoff

- Production Mac: `bubbles@192.168.1.11`; Gator **2.0.15-bbd**, candidate commit `c220041d72710f6a8b4fcc4de97d026f557d63a6`.
- Public Caddy route was restored at **16:40:17 UTC** at the user’s request so their production phone could reconnect. External checks passed: production ping `200` JSON, anonymous server-info and synthetic invalid-token checks `401`, forged local/admin headers `404`, staging ping `200` JSON. The original full Caddy config hash was restored. **Keep public access on unless the owner asks otherwise.**
- Messages Helper is authenticated and shows **Connected**.
- Production Google Messages RCS was explicitly unpaired and freshly paired with owner approval; the owner confirmed the phone’s diving-mask emoji at about **16:38 UTC**. New pairing initially worked and imported messages.
- RCS import went from **221 messages** to **953**, then **1,219 messages / 25 attachments** across **123 conversations**. At **16:44 UTC**, inbox and sweep calls began returning **401 Unauthorized**. The latest visible RCS panel at **16:47:28 UTC** showed **Paired, Disconnected**, phone responding, browser session active, and **“Session expired — re-authenticate.”** The Home panel showed **Overall Unhealthy / Readiness Not Ready**.
- Latest read-only database status at **16:47:56 UTC**: 123 conversations, 1,219 messages, sync outcomes **101 pending, 17 clean, 5 error**. SQLite `quick_check` passed. The RCS data stopped increasing after the 401s.
- The scheduled cookie-refresh log showed a refresh at **16:47:39 UTC**, result `applied`, `stale=false`; the subsequent RCS state remained disconnected with five sync errors. The prior refresh log timestamp (16:32:39) predates fresh pairing and therefore does not explain the first 401. The root cause remains unknown. Do not infer that the 16:47 refresh fixed it.
- The Android companion session is working on **isolated synthetic tests**. It confirms that no live Android send/receive, attachment echo, reconnect, or notification acceptance against this production install has completed. It has a separate Samsung phone/UI lease; do not operate that phone or change its Google Messages pairing. Companion said its current isolated fixture expires around **17:18:26 UTC**.

## Next steps

1. Recheck production Gator Home and Google Messages (RCS) status, the latest fixed-result refresh entry, and fresh RCS database/log aggregates. Establish whether the 16:47 automatic cookie refresh restored connection or whether 401/disconnected persists. Keep logs to fixed event/status fields; never print credentials, cookies, auth tokens, process environments, or raw session files.
2. Investigate likely session invalidation around 16:44. The Android companion reports it did not interact with Google Messages or device pairing. That does not identify the cause. Check with the owner about sign-out, re-pairing, or another client activity near 16:44. Source review could not distinguish revoked Google permission from stale/invalid cookies using 401 alone.
3. Avoid another Unpair/reset: the replacement pairing did work and imported over a thousand messages. The RCS UI asks for **fresh cookies** to re-authenticate without re-pairing; coordinate with the owner before any new credential capture or manual credential submission. The installed refresh job runs every 15 minutes and is already enabled.
4. Once reads resume, wait for a successful current-generation reconciliation and Home **Healthy / Ready**. Pairing/Connected badges and message counts alone do not prove ongoing reads.
5. Separately coordinate a real, owner-authorized Android integration test against this production server: send/receive, canonical message echo, attachment/media, reconnect, and notification/sync continuity. Existing isolated fixtures do not satisfy this.
6. Preserve public access while resolving the RCS failure because the owner explicitly asked for it to stay available for their production phone. Do not send test messages outside the companion’s already-approved recipient scope, and do not reuse that scope for any new sender.

## Operational caveats already established

- Production auto-start is **off**, unchanged. The app is expected to be opened manually after a reboot; unattended startup is not proven. The unsafe historical watchdog remains disabled/unloaded.
- Production AMFI is **off**, unchanged. AMFI-on helper/reboot acceptance was on the development Mac only. Do not claim production AMFI-on acceptance or change boot security settings as part of this diagnosis.
- Installed package is an owner-authorized local-compatible **ad-hoc** build, not a notarized Developer-ID acceptance.
- The previous 503 was set in Caddy’s live admin API by replacing only `gator.munkledata.com` route 1 with a static 503 maintenance response. The reviewed script restored the exact original route and whole original config. Do not rerun hold/restore phases unnecessarily.
- No product source changes were made as part of the production install or RCS recovery.

## Evidence paths

- This handoff is in `/Users/munkle/github/BB/bluebubbles-server/HANDOFF-2026-10-04-production-readiness.md`.
- Deployment evidence and receipts: `/Users/munkle/github/BB/gator-prod-install-2026-10-04-yc_3ridq/`.
- Caddy restoration receipt: `/Users/munkle/github/BB/gator-prod-install-2026-10-04-yc_3ridq/receipts/ingress-restore.json`.
- External checks after restoration: `/Users/munkle/github/BB/gator-prod-install-2026-10-04-yc_3ridq/external-after-restore.json`.
- Latest RCS/readiness recheck: `/Users/munkle/github/BB/gator-prod-install-2026-10-04-yc_3ridq/readiness-recheck-20261004-1644.json`.
- Overall readiness ledger: `/Users/munkle/github/BB/gator-prod-readiness-2026-10-03-ukr6o7x1/readiness-status.json`.
- Private production evidence directory on the Mac: `/Users/bubbles/.gator-upgrade-20261004-uorgqz2d/`.
- Safe remote access used: strict-host-key-checked SSH as `bubbles`; production app local API is loopback port 1235. Keep all queries read-only unless a concrete, reviewed recovery action is needed.

The important new information after the earlier “just catching up” assessment is the **401 authentication failure**. That earlier assessment was superseded by fresh server logs and the disconnected RCS screen. The one-line takeaway is: **publicly serving, helper connected, RCS authentication broken, live Android integration unverified.**
