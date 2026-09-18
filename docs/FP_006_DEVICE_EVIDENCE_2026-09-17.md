# FP-006 current-client device evidence — 2026-09-17

## Scope

- Physical device: Samsung `SM-S938U1`, Android 16 / API 36.
- Retirement and AppleScript client: Gator RN `0.1.51-debug`, built from RN baseline
  `ce508851d471` plus the current FP-006 working tree.
- Live RCS client: production Gator Android `0.1.53`, build 73.
- Server: installed Gator `2.0.15-bbd` at `https://gator-next.munkledata.com`. The separately
  inspected server repository was at baseline `c75c7508bf26` plus the current remediation working
  tree; this report does not infer the installed artifact's source SHA from that working tree.
- Authentication: the approved scoped debug credential named `FP-006 temporary 2026-09-16` was
  revoked after its run. Self-revocation returned HTTP 200 with `revoked: true`; the same bearer then
  returned HTTP 401, and the local record showed `REVOKED`. The production RCS check used the phone's
  existing active credential unchanged; no new production credential was created.

No private message content, bearer value, browser session value, device serial, or screenshot is
retained in this report.

## Observed results

| Boundary | Physical-device/runtime result |
| --- | --- |
| Server authority | The initial authenticated `GET /api/v1/server/info` returned HTTP 200 with `private_api: false`, `supports_imessage_text_with_attachment: false`, `supports_icloud_account: false`, and `rcs: false`. RCS was enabled only for the later pairing proof; this did not change the permanently false Private API capabilities. |
| Retired host runtime | After connecting, syncing, opening chats, sending one plain message, and exercising the saved-state controls, the Mac process inventory contained zero retired Private API, BlueBubbles helper, FaceTime helper, or Barcelona executables. The normal Messages process had no retired helper library injected. |
| Current-client settings and health | The full Android Settings list exposed no Messages Private API, FaceTime, or iMessage Account control. Server Health placed both Private API families under retired features. |
| Existing iMessage UI | A real existing iMessage group showed a plain `iMessage` text field with no attachment, contact, audio, effect, or FaceTime control. Long-pressing an existing outgoing message offered only local-safe actions—no Reply, reaction, Edit, or Unsend. The retained Delete entry is the client-local action documented by the source audit. |
| Plain existing-chat send | The physical debug client sent one previously approved harmless text to an existing short-code chat, and the outgoing bubble reached `Sent`. Since live capability was `rcs: false` and current RN rejects an `RCS;-;` send in that state, this proves the retained plain AppleScript route rather than an RCS send. |
| Saved-state migration condition | With Gator stopped, only canonical `enablePrivateApi` and `enableFtPrivateApi` were seeded to JSON `true`. After restart, both legacy desktop controls appeared checked with their retirement explanation, and Home reported the corresponding required retired dependencies unhealthy. Each control was cleared through the real Settings UI and native confirmation. Both values persisted false; no retired helper process, injected library, socket, or handshake appeared. |
| Live RCS pairing and storage | A fresh Google Messages web session was used to pair the installed host with the Samsung phone. Gator reported `RCS bridge is paired and connected`, `Phone responding: yes`, and `Browser session active: yes`; the phone listed the `libgm (Mac OS)` companion. `rcs-session.json` existed with owner-only mode `0600`. No session value is recorded here. |
| Representative RCS/local action | Production Gator `0.1.53` build 73 connected using its pre-existing active device credential, loaded the Google-backed SMS conversation list, opened an existing short-code conversation, and cleared that conversation's unread badge. This is representative live RCS-backed conversation/cache plus client-local state evidence; without a sidecar/API trace, it is not proof of a phone-side remote read mutation or a claim that RCS send, media, or reactions were tested. |
| Cleanup and final state | The installed host finished with `rcsEnabled=false`, `enablePrivateApi=false`, and `enableFtPrivateApi=false`; the RCS sidecar process count was zero. The paired owner-only session was preserved, unauthenticated ping returned HTTP 200, and the phone's temporary stay-awake override was returned to `0`. |

## Exact route/action coverage

This table distinguishes actions physically exercised from focused current-source and UI boundary
checks. FP-006 requires truthful retirement and one representative supported fallback, not positive
testing of every unavailable helper feature.

| Route/action row | Focused evidence |
| --- | --- |
| Message text | Physical existing-chat plain text reached `Sent` while RCS was false, exercising the AppleScript fallback. Current source rejects rich iMessage fields and gates the separate RCS transport on live RCS capability. |
| Scheduled message create/update | Focused source review showed that new schedules retain plain text only; compatible stale rows can be converted, while helper-only fidelity cannot be added or restored. This row was not physically invoked. |
| New chat | Current source and client surfaces allow the capability-gated one-recipient RCS path and expose no new-iMessage-chat fallback. This row was not physically invoked. |
| Attachment/upload/contact | The physical iMessage composer exposed none of these controls. Focused source review restricts the retained media/contact path to live RCS and rejects iMessage dispatch. |
| Reaction | Physical iMessage long-press exposed no reaction control. Focused source review gates the retained reaction path to live RCS. No RCS reaction was sent. |
| Typing/read/unread | Opening a Google-backed conversation in the production client cleared its unread badge, providing live RCS-backed cache and local unread-state proof. No sidecar/API trace was captured to claim a phone-side remote read mutation. Source review keeps iMessage remote mutations unavailable and identifies local unread state as local only. |
| Edit/unsend/delete | Physical iMessage long-press exposed no Edit or Unsend. The remaining Delete action was confirmed as client-local by source review and was not presented as remote Messages mutation. |
| Group mutation | Current client surfaces contain no group-mutation controls for the retired helper path; focused source review keeps all corresponding iMessage operations unavailable. This row was not physically invoked. |
| Availability/account | Current Settings exposed no iMessage Account control, and focused source review found no supported availability/account mutation path. This row was not physically invoked. |
| FaceTime | Current client surfaces exposed no FaceTime controls. Saved-state clearing did not start a FaceTime helper, socket, or handshake; focused source review rejects all commands and drops helper-originated events. No positive FaceTime action was attempted. |

## Supported-boundary conclusion

A literal older-client installation was not upgraded in place. The owner explicitly excludes the old
Flutter app, old BlueBubbles Server, and older RN clients from support, so installing one would test an
unsupported boundary. The controlled persisted-true host drill plus the current supported client
covers the relevant migration risk: stale settings cannot restore helper authority and can be cleared
through the actual desktop UI.

Positive helper and FaceTime tests are intentionally not applicable after permanent retirement. The
live RCS check is deliberately representative rather than broad; RCS send, media, reactions, and the
rest of the general RCS matrix remain owned by the separate RCS backlog and are not closed by FP-006.

## Verification kept intentionally narrow

- One previously completed Node 24 TypeScript compile check for the FP-006 RN working tree.
- One physical debug-client pass for retired UI, local-only actions, and plain AppleScript text.
- One stopped-state saved-true restart, real desktop clearing pass, and post-action process/socket check.
- One live RCS pair/connect check and one production-client conversation-open/unread-clear action.
- One credential revocation check and one final config, sidecar, session-permission, ping, and phone
  stay-awake-state check.

No full Jest, mutation, legacy-client, positive helper, positive FaceTime, broad RCS-send, media, or
reaction suite was run.
